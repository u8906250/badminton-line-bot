// 記帳匯出 Excel：名單的範圍要和記帳頁的金額對得起來；檔案要是正確的 .xlsx；下載連結的簽章與期限。
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import { createTestDb } from './d1.mts';
const SRC = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const L = await import(SRC + '/src/ledger.ts');
const X = await import(SRC + '/src/ledgerexport.ts');
const { xlsx } = await import(SRC + '/src/xlsx.ts');

const { DB, q } = createTestDb(SRC + '/schema.sql');
const env: any = { DB, LINE_CHANNEL_SECRET: 'test-secret' };
const t0 = '2026-01-01T00:00:00.000Z';
for (const [id, n] of [['U1', '甲'], ['U2', '乙'], ['U3', '丙'], ['U4', '丁'], ['U5', '戊']]) q('INSERT INTO users VALUES (?,?,NULL,?)', id, n, t0);
q(`INSERT INTO clubs (id, line_group_id, name, casual_fee, casual_fees, created_at) VALUES ('c1','G1','快樂/羽球團',200,'[{"amount":200,"label":null},{"amount":150,"label":"學生"}]',?)`, t0);
q(`INSERT INTO clubs (id, line_group_id, name, casual_fee, created_at) VALUES ('c2','G2','別團',200,?)`, t0);
for (const [u, r] of [['U1', 'owner'], ['U2', 'admin'], ['U3', 'member'], ['U4', 'member'], ['U5', 'member']])
  q(`INSERT INTO club_members (club_id, user_id, role, joined_at) VALUES ('c1',?,?,?)`, u, r, t0);
q(`UPDATE club_members SET nickname='小丙' WHERE user_id='U3'`);
const club = (id = 'c1') => q(`SELECT * FROM clubs WHERE id=?`, id)[0];

const NOW = Date.parse('2026-10-10T04:00:00.000Z'); // 台北 10/10 12:00
const Q4 = { from: '2026-10-01', to: '2026-12-31' };

// 季打：甲已繳、乙未繳、教練免季費；季費 0 的季期不列
// 第四季綁在週日的時段；友誼季是所有時段共用的舊季期（schedule_id 是 NULL）
q(`INSERT INTO schedules (id, club_id, weekday, start_time, end_time, courts, capacity) VALUES ('sun','c1',0,'18:00','20:00',2,15)`);
q(`INSERT INTO seasons (id, club_id, name, start_date, end_date, fee, schedule_id) VALUES ('q4','c1','第四季','2026-10-01','2026-12-31',3000,'sun')`);
q(`INSERT INTO seasons (id, club_id, name, start_date, end_date, fee) VALUES ('free','c1','友誼季','2026-11-01','2026-11-30',0)`);
q(`INSERT INTO seasons (id, club_id, name, start_date, end_date, fee) VALUES ('q3','c1','第三季','2026-07-01','2026-09-30',2500)`); // 期間外
q('INSERT INTO users VALUES (?,?,NULL,?)', 'ext_coach', '教練', t0);
const sm = (season: string, uid: string, paidAt: string | null, exempt = 0) =>
  q(`INSERT INTO season_members (season_id, user_id, fee_paid, paid_at, fee_exempt) VALUES (?,?,?,?,?)`, season, uid, paidAt ? 1 : 0, paidAt, exempt);
sm('q4', 'U1', '2026-09-30T17:00:00.000Z'); // 台北 10/1 凌晨勾的
sm('q4', 'U2', null);
sm('q4', 'ext_coach', null, 1);
sm('free', 'U1', null);
sm('q3', 'U1', '2026-07-02T00:00:00.000Z');

const session = (id: string, startUtc: string, status = 'done', club = 'c1') =>
  q(`INSERT INTO sessions (id, club_id, start_at, end_at, courts, capacity, reg_open_at, reg_close_at, status) VALUES (?,?,?,?,2,15,?,?,?)`,
    id, club, startUtc, startUtc, startUtc, startUtc, status);
session('oct4', '2026-10-04T10:00:00.000Z');              // 10/4（日）18:00
session('rain', '2026-10-06T10:00:00.000Z', 'cancelled');
session('oct14', '2026-10-14T10:00:00.000Z', 'open');      // 還沒開打
session('other', '2026-10-04T10:00:00.000Z', 'done', 'c2');

let n = 0;
const REG = '(id, session_id, user_id, guest_name, kind, status, queued_at, attended, fee_amount, fee_paid, updated_at)';
const casual = (sid: string, uid: string, o: { guest?: string; status?: string; attended?: number | null; amount?: number | null; paid?: number } = {}) =>
  q(`INSERT INTO registrations ${REG} VALUES (?,?,?,?,'casual',?,?,?,?,?,?)`,
    `r${String(++n).padStart(2, '0')}`, sid, uid, o.guest ?? null, o.status ?? 'confirmed', new Date(Date.parse(t0) + n).toISOString(), o.attended ?? null, o.amount ?? null, o.paid ?? 0, t0);
casual('oct4', 'U3', { attended: 1, amount: 200, paid: 1 });              // 已收 200（暱稱 小丙）
casual('oct4', 'U3', { guest: '阿明', attended: 1, amount: 180, paid: 1 }); // 朋友，已收 180
casual('oct4', 'U4');                                                       // 未收 200
casual('oct4', 'U5', { amount: 150 });                                      // 未收 150（報名時選了學生的價錢）
casual('oct4', 'U5', { guest: '沒來', attended: 0 });                       // 缺席
casual('oct4', 'U5', { guest: '臨時有事', attended: 2 });                   // 請假
casual('oct4', 'U5', { guest: '候補', status: 'waitlist' });                // 沒上場：不列
casual('oct4', 'U4', { guest: '退掉', status: 'cancelled', amount: 200, paid: 1 }); // 收了又取消：已收，備註
casual('oct4', 'U4', { guest: '請假照收', attended: 2, amount: 100, paid: 1 });   // 點名請假但收了錢：已收，備註寫請假
casual('rain', 'U4');                                                       // 場次取消、沒收：不列
casual('oct14', 'U4');                                                      // 還沒開打、沒收：不列
casual('oct14', 'U3', { amount: 200, paid: 1 });                            // 還沒開打但先收了：已收
casual('other', 'U4');                                                      // 別的球團

q(`INSERT INTO ledger_entries (id, club_id, category, amount, occurred_on, note, created_by, created_at) VALUES
  ('e1','c1','venue',1200,'2026-10-04','10 月場租','U1',?), ('e2','c1','shuttle',800,'2026-10-02',NULL,'U1',?),
  ('e3','c1','other_income',500,'2026-10-05','贊助','U1',?), ('e4','c2','venue',999,'2026-10-04',NULL,'U1',?),
  ('e5','c1','venue',1200,'2026-09-04',NULL,'U1',?)`, t0, t0, t0, t0, t0);

// ---------- 名單 ----------
const d = await X.ledgerExport(env, club(), Q4, NOW);
assert.deepEqual(d.seasons, [ // 和「季打」頁一樣依名字排
  { season: '第四季', slot: '每週日 18:00–20:00', name: '乙', fee: 3000, status: '未繳', paidOn: null },
  { season: '第四季', slot: '每週日 18:00–20:00', name: '教練', fee: 3000, status: '免季費', paidOn: null },
  { season: '第四季', slot: '每週日 18:00–20:00', name: '甲', fee: 3000, status: '已繳', paidOn: '2026-10-01' },
]);
assert.deepEqual(d.casual.map((r: any) => [r.date, r.time, r.name, r.amount, r.status, r.note]), [
  ['2026-10-04（日）', '18:00', '小丙', 200, '已收', ''],
  ['2026-10-04（日）', '18:00', '阿明（小丙 的朋友）', 180, '已收', ''],
  ['2026-10-04（日）', '18:00', '丁', 200, '未收', ''],
  ['2026-10-04（日）', '18:00', '戊', 150, '未收', ''],
  ['2026-10-04（日）', '18:00', '沒來（戊 的朋友）', null, '不收', '點名缺席'],
  ['2026-10-04（日）', '18:00', '臨時有事（戊 的朋友）', null, '不收', '點名時請假'],
  ['2026-10-04（日）', '18:00', '退掉（丁 的朋友）', 200, '已收', '報名已取消'],
  ['2026-10-04（日）', '18:00', '請假照收（丁 的朋友）', 100, '已收', '點名時請假'],
  ['2026-10-14（三）', '18:00', '小丙', 200, '已收', ''],
]);
assert.deepEqual(d.entries.map((e: any) => e.date), ['2026-10-02', '2026-10-04', '2026-10-05'], '日期由舊到新、只有這個球團、期間內');

// 名單加起來要等於記帳頁的金額
const s = await L.ledgerSummary(env, club(), Q4, NOW);
assert.deepEqual(d.summary, s);
const total = (rows: any[], st: string) => rows.filter((r) => r.status === st).reduce((a, r) => a + (r.amount ?? r.fee ?? 0), 0);
assert.equal(total(d.seasons, '已繳'), s.season.paid);
assert.equal(total(d.seasons, '未繳'), s.season.unpaid);
assert.equal(d.casual.filter((r: any) => r.status === '已收').length, s.casual.paidCount);
assert.equal(total(d.casual, '已收'), s.casual.paid);
assert.equal(d.casual.filter((r: any) => r.status === '未收' && r.amount).length, s.casual.unpaidCount);
assert.equal(total(d.casual, '未收'), s.casual.unpaid);

// ---------- 工作表 ----------
const sheets = X.ledgerSheets(club(), d, NOW);
assert.deepEqual(sheets.map((sh: any) => sh.name), ['摘要', '季打費', '臨打費', '收支明細']);
const find = (sh: any, label: string) => sh.rows.find((r: any[]) => r.includes(label));
assert.deepEqual(find(sheets[0], '結餘'), ['結餘', s.balance]);
// 點名時請假、缺席的臨打：摘要列出人次（收了錢的也算），並說明不算未收
assert.deepEqual(find(sheets[0], '臨打點名時請假'), ['臨打點名時請假', null, '2 人次']);
assert.deepEqual(find(sheets[0], '臨打點名缺席'), ['臨打點名缺席', null, '1 人次']);
assert.ok(find(sheets[0], '點名時請假或缺席、又沒收錢的臨打不算未收，在「臨打費」的備註看得到是誰。'));
assert.deepEqual(sheets[0].bold.map((i: number) => sheets[0].rows[i][0]), ['快樂/羽球團 記帳', '收入', '收入合計（已收）', '支出合計', '結餘']);
assert.deepEqual(find(sheets[0], '期間'), ['期間', '2026-10-01 – 2026-12-31']);
assert.deepEqual(find(sheets[0], '匯出時間'), ['匯出時間', '2026-10-10 12:00']);
assert.deepEqual(sheets[1].rows[0], ['季期', '時段', '姓名', '季費', '狀態', '勾已繳日期']);
assert.deepEqual(find(sheets[1], '已繳 1 人'), ['合計', '', '已繳 1 人', 3000]);
assert.deepEqual(find(sheets[1], '未繳 1 人'), ['', '', '未繳 1 人', 3000]);
assert.deepEqual(find(sheets[1], '教練'), ['第四季', '每週日 18:00–20:00', '教練', null, '免季費', null], '免季費的不寫金額');
assert.deepEqual(find(sheets[2], '已收 5 人次'), ['合計', '', '已收 5 人次', 880]);
assert.deepEqual(find(sheets[2], '未收 2 人次'), ['', '', '未收 2 人次', 350]);
assert.deepEqual(find(sheets[3], '贊助'), ['2026-10-05', '其他收入', 500, null, '贊助']);
assert.deepEqual(find(sheets[3], '合計'), ['合計', '', 500, 2000]);
for (const sh of sheets) assert.ok(sh.bold.includes(0), `${sh.name} 的標題列是粗體`);
// 沒有資料的期間：寫一句說明，不是空白
const empty = X.ledgerSheets(club(), await X.ledgerExport(env, club(), { from: '2030-01-01', to: '2030-12-31' }, NOW), NOW);
assert.ok(!find(empty[0], '臨打點名時請假') && !find(empty[0], '臨打點名缺席'), '沒有的話不列');
assert.deepEqual(empty.slice(1).map((sh: any) => sh.rows.at(-1)[0]), ['這段期間沒有要收季費的季期', '這段期間沒有臨打費紀錄', '這段期間沒有登記場地費、羽球費等收支']);
assert.equal(X.exportFilename(club(), Q4), '快樂羽球團記帳_2026-10-01_2026-12-31.xlsx', '檔名拿掉不能用的字元');
assert.equal(X.exportFilename(club(), { from: null, to: null }), '快樂羽球團記帳_全部.xlsx');

// 個人季費：名單的金額用調整過的；季期季費是 0、但有人調整成要收的也列；合計照樣對得起記帳頁
q(`UPDATE season_members SET fee_amount = 2000 WHERE season_id = 'q4' AND user_id = 'U2'`);
q(`UPDATE season_members SET fee_amount = 800 WHERE season_id = 'free' AND user_id = 'U1'`);
const d2 = await X.ledgerExport(env, club(), Q4, NOW);
assert.deepEqual(d2.seasons.map((r: any) => [r.season, r.slot, r.name, r.fee, r.status]), [
  ['第四季', '每週日 18:00–20:00', '乙', 2000, '未繳'],
  ['第四季', '每週日 18:00–20:00', '教練', 3000, '免季費'],
  ['第四季', '每週日 18:00–20:00', '甲', 3000, '已繳'],
  ['友誼季', '所有時段', '甲', 800, '未繳'],
]);
assert.equal(total(d2.seasons, '已繳'), d2.summary.season.paid);
assert.equal(total(d2.seasons, '未繳'), d2.summary.season.unpaid);
assert.equal(d2.summary.season.unpaid, 2800);
q(`UPDATE season_members SET fee_amount = NULL`);

// ---------- .xlsx 檔案本身：zip 結構、CRC、內容 ----------
function unzip(buf: Uint8Array): Map<string, string> {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out = new Map<string, string>();
  let p = 0;
  while (v.getUint32(p, true) === 0x04034b50) {
    assert.equal(v.getUint16(p + 8, true), 0, '不壓縮');
    const crc = v.getUint32(p + 14, true);
    const size = v.getUint32(p + 18, true);
    const nameLen = v.getUint16(p + 26, true);
    const name = new TextDecoder().decode(buf.subarray(p + 30, p + 30 + nameLen));
    const data = buf.subarray(p + 30 + nameLen, p + 30 + nameLen + size);
    assert.equal(crc32(data), crc, `${name} 的 CRC`);
    out.set(name, new TextDecoder().decode(data));
    p += 30 + nameLen + size;
  }
  // 中央目錄的筆數要等於檔案數
  const end = buf.byteLength - 22;
  assert.equal(v.getUint32(end, true), 0x06054b50);
  assert.equal(v.getUint16(end + 10, true), out.size);
  assert.equal(v.getUint32(end + 16, true), p, '中央目錄接在檔案後面');
  return out;
}
const files = unzip(xlsx(sheets));
assert.deepEqual([...files.keys()], [
  '[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/sharedStrings.xml',
  'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml', 'xl/worksheets/sheet3.xml', 'xl/worksheets/sheet4.xml',
]);
assert.match(files.get('xl/workbook.xml')!, /<sheet name="摘要" sheetId="1" r:id="rId1"\/>.*<sheet name="收支明細" sheetId="4" r:id="rId4"\/>/);
// 文字存在共用字串表（同樣的文字只存一次），儲存格放編號；數字直接存，金額可以加總
const shared = (f: Map<string, string>) => [...f.get('xl/sharedStrings.xml')!.matchAll(/<si><t[^>]*>(.*?)<\/t><\/si>/g)].map((m) => m[1]);
const strs = shared(files);
assert.equal(new Set(strs).size, strs.length, '不重複');
const s3 = files.get('xl/worksheets/sheet3.xml')!;
assert.ok(s3.includes(`<c r="C3" t="s"><v>${strs.indexOf('阿明（小丙 的朋友）')}</v></c><c r="D3" s="2"><v>180</v></c>`));
assert.ok(s3.includes(`<c r="A1" t="s" s="1"><v>${strs.indexOf('日期')}</v></c>`), '標題列粗體');
// 使用者輸入的文字要跳脫，控制字元拿掉；前後有空白的保留；工作表名稱去掉不允許的字元、不重複
const odd = unzip(xlsx([{ name: 'a/b', rows: [['<b>&"\u0007x', ' 前面有空白']] }, { name: 'a b', rows: [[1]] }, { name: '', rows: [] }]));
assert.ok(odd.get('xl/sharedStrings.xml')!.includes('<si><t>&lt;b&gt;&amp;&quot;x</t></si><si><t xml:space="preserve"> 前面有空白</t></si>'));
assert.match(odd.get('xl/workbook.xml')!, /name="a b".*name="a b\(2\)".*name="Sheet3"/);

// ---------- 下載連結 ----------
const link = await X.exportLink(env, 'c1', 'U2', Q4, NOW);
assert.match(link, /^\/exports\/ledger\/[\w-]+\.[\w-]+$/);
const token = link.split('/').pop()!;
const res = await X.ledgerDownload(env, token, NOW + 60_000);
assert.equal(res.status, 200);
assert.equal(res.headers.get('Content-Type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
assert.equal(res.headers.get('Content-Disposition'), `attachment; filename="ledger.xlsx"; filename*=UTF-8''${encodeURIComponent('快樂羽球團記帳_2026-10-01_2026-12-31.xlsx')}`);
const got = unzip(new Uint8Array(await res.arrayBuffer()));
assert.ok(shared(got).includes('教練'));
const status = async (tok: string, at = NOW) => (await X.ledgerDownload(env, tok, at)).status;
assert.equal(await status(token, NOW + 11 * 60_000), 403, '超過 10 分鐘就失效');
const [body, sig] = token.split('.');
const forged = Buffer.from(JSON.stringify({ c: 'c1', u: 'U3', f: null, t: null, e: NOW + 600_000 })).toString('base64url');
assert.equal(await status(`${forged}.${sig}`), 403, '改了內容簽章就不對');
assert.equal(await status(`${body}.${sig.slice(0, -2)}xx`), 403);
assert.equal(await status('garbage'), 403);
assert.equal(await status(`${body}.${sig}.x`), 403);
assert.equal((await X.ledgerDownload({ ...env, LINE_CHANNEL_SECRET: 'other' }, token, NOW)).status, 403, '換了 channel secret 舊連結就失效');
assert.match(await (await X.ledgerDownload(env, 'garbage', NOW)).text(), /重新按「匯出 Excel」/);
// 一般成員拿不到；拿到連結之後被取消管理員也不行
assert.equal(await status((await X.exportLink(env, 'c1', 'U3', Q4, NOW)).split('/').pop()!), 403);
q(`UPDATE club_members SET role='member' WHERE user_id='U2'`);
assert.equal(await status(token), 403);
assert.equal(await status((await X.exportLink(env, 'nope', 'U1', Q4, NOW)).split('/').pop()!), 404);

console.log('ALL LEDGER EXPORT TESTS PASSED');

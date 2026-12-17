// 官方帳號一對一聊天室的常見問題：地點、時間、費用、規則、還有沒有名額。用目前的場次與設定回答，用 reply 回覆（不計費）。
// 呼叫的地方在 apply.ts 的 handleChat；群組裡不會觸發。

import type { Club, Env, Session } from './types';
import { feeOptions } from './service';
import { formatLocal, iso, partsIn } from './time';

export type Topic = '地點' | '時間' | '費用' | '名額' | '規則';

const TOPICS: [Topic, RegExp][] = [
  ['地點', /地點|地址|在哪|哪裡|哪邊|場地(?!費)|球館|怎麼去/],
  ['時間', /時間|幾點|什麼時候|甚麼時候|何時|哪一?天|星期幾|禮拜幾/],
  ['費用', /費用|臨打費|場地費|多少錢|價錢|價格|收費|怎麼收|幾元|幾塊/],
  ['名額', /名額|空位|缺人|缺額|額滿|滿了|剩幾|有位/],
  ['規則', /規則|規定|注意事項/],
];

/** 看得出是在問事情 */
const ASKING = /[?？嗎呢]|多少|幾|哪|什麼|甚麼|何時|怎麼|如何|請問|想問|還有/;
/** 在問能不能通融、個別情況，固定答案答不了（例如「費用可以轉帳嗎」） */
const SPECIAL = /可以|能不能|能否|方便/;

/**
 * 這句話在問哪幾項。talking = 他正在和管理員對話（有進行中的申請），這時只有明顯在問這幾項才算，免得機器人一直插話：
 * 整句就是關鍵字（「地點」「時間、費用」），或是短短一句問句，而且不是在問能不能通融。
 */
export function faqTopics(message: string, talking: boolean): Topic[] {
  const t = message.normalize('NFKC').trim();
  if (!t || t.length > 40) return [];
  const topics = TOPICS.filter(([, re]) => re.test(t)).map(([name]) => name);
  const rest = TOPICS.reduce((x, [, re]) => x.replace(new RegExp(re.source, 'g'), ''), t).replace(/[\s、,。.和跟與]/g, '');
  if (talking && rest && (!ASKING.test(t) || SPECIAL.test(t))) return [];
  return topics;
}

type Counted = Session & { confirmed: number; waitlist: number };

/** 那一場（還沒開打、沒取消的話），不然就是球團最近的下一場。 */
async function pickSession(env: Env, club: Club, sessionId: string | null, now: number): Promise<Counted | null> {
  return env.DB.prepare(
    `SELECT s.*,
            (SELECT COUNT(*) FROM registrations r WHERE r.session_id = s.id AND r.status = 'confirmed') AS confirmed,
            (SELECT COUNT(*) FROM registrations r WHERE r.session_id = s.id AND r.status = 'waitlist') AS waitlist
     FROM sessions s WHERE s.club_id = ?1 AND s.start_at > ?2 AND s.status NOT IN ('cancelled', 'done')
     ORDER BY s.id = ?3 DESC, s.start_at LIMIT 1`,
  )
    .bind(club.id, iso(now), sessionId ?? '')
    .first<Counted>();
}

function seats(club: Club, s: Counted): string {
  const left = s.capacity - s.confirmed;
  const room = left > 0 ? `剩 ${left} 個名額` : `已滿${s.waitlist ? `，候補 ${s.waitlist} 人` : '，可以排候補'}`;
  if (s.status === 'closed') return `已經截止報名（${left > 0 ? `還有 ${left} 個空位` : '已滿'}）`;
  if (s.status === 'scheduled') return `${room}，${formatLocal(Date.parse(s.reg_open_at), club.timezone)} 開放報名`;
  return `報名中，${room}`;
}

/** 回答某個球團的這幾項。地點、時間、名額講的是哪一場，寫在第一行。 */
export async function faqAnswer(env: Env, club: Club, topics: Topic[], sessionId: string | null, now: number): Promise<string> {
  const s = topics.some((t) => t === '地點' || t === '時間' || t === '名額') ? await pickSession(env, club, sessionId, now) : null;
  const end = s && partsIn(Date.parse(s.end_at), club.timezone);
  const none = '目前沒有排定的場次';
  const line: Record<Topic, () => string> = {
    地點: () => (s ? [s.venue, s.court_no].filter(Boolean).join(' ') || '還沒填，請問管理員' : none),
    時間: () => (s ? `${formatLocal(Date.parse(s.start_at), club.timezone)}–${end!.hour}:${end!.minute}` : none),
    費用: () => {
      const fees = feeOptions(club).filter((o) => o.amount > 0);
      return fees.length ? `臨打 ${fees.map((o) => `$${o.amount}${o.label ? `（${o.label}）` : ''}`).join('、')}` : '還沒填，請問管理員';
    },
    名額: () => (s ? seats(club, s) : none),
    規則: () => (club.rules ? `\n${club.rules}` : '沒有另外的規則'),
  };
  return [`${club.name}${s ? ` ${formatLocal(Date.parse(s.start_at), club.timezone)}` : ''}`, ...topics.map((t) => `・${t}：${line[t]()}`)].join('\n');
}

/**
 * 沒有進行中申請的人在問哪些球團：他是成員的、以前申請過的；都沒有的話，這個官方帳號只服務一個球團時就是它
 * （服務好幾個球團時猜不出來，回傳空的）。
 */
export async function faqClubs(env: Env, userId: string): Promise<Club[]> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM clubs WHERE id IN (SELECT club_id FROM club_members WHERE user_id = ?1 UNION SELECT club_id FROM applications WHERE user_id = ?1)
        OR ((SELECT COUNT(*) FROM clubs) = 1
            AND NOT EXISTS (SELECT 1 FROM club_members WHERE user_id = ?1) AND NOT EXISTS (SELECT 1 FROM applications WHERE user_id = ?1))
     ORDER BY created_at LIMIT 3`,
  )
    .bind(userId)
    .all<Club>();
  return results;
}

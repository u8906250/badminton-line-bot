// 臨時報名申請頁：給不在 LINE 群組裡的人用，不用 LINE 登入。網址：apply?club=<球團 id>&s=<場次 id>
// （管理員在「管理 → 場次」每一場的「臨時申請」複製）。只申請連結上的那一場，場次報名中才收申請。
// 沒有 s 的網址（專屬連結）只看自己的申請與留言。
// 第一次送出申請時後端發一把金鑰，存在這支手機的瀏覽器（localStorage）和網址的 #k=…（專屬連結）裡，之後用它認人。
// 留言只在這個頁面上，不經過 LINE；頁面開著時定時更新。規則在後端的 src/apply.ts。

(() => {
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const clubId = params.get('club') || '';
  const sessionId = params.get('s') || '';
  const STORE = `bmt.apply.${clubId}`;
  const POLL_MS = 15_000;
  const WEEKDAYS = '日一二三四五六';
  let key = null;
  let data = null;
  let signature = '';

  // ---------- 金鑰：網址的 #k= 優先（從專屬連結打開），其次是這支手機記住的 ----------

  function loadKey() {
    const fromLink = new URLSearchParams(location.hash.slice(1)).get('k');
    if (fromLink) return fromLink;
    try { return localStorage.getItem(STORE); } catch { return null; }
  }
  function saveKey(k) {
    key = k;
    try { localStorage.setItem(STORE, k); } catch { /* 存不了就靠網址上的專屬連結 */ }
    history.replaceState(null, '', `${location.pathname}${location.search}#k=${encodeURIComponent(k)}`);
  }
  function forgetKey() {
    key = null;
    try { localStorage.removeItem(STORE); } catch { /* 沒存過 */ }
    history.replaceState(null, '', `${location.pathname}${location.search}`);
  }
  // 專屬連結不帶場次：打開只看自己的申請與留言
  const myLink = () => `${location.origin}${location.pathname}?club=${encodeURIComponent(clubId)}#k=${encodeURIComponent(key)}`;

  async function call(path, body) {
    const res = await fetch(`/api/apply/${encodeURIComponent(clubId)}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { ...(key ? { 'X-Apply-Key': key } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(out.error || '發生錯誤，請稍後再試');
    return out;
  }

  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => (t.hidden = true), 3000);
  }

  // ---------- 顯示 ----------

  function parts(iso) {
    return Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: data.club.timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]),
    );
  }
  function when(s) {
    const a = parts(s.startAt);
    const b = parts(s.endAt);
    const wd = WEEKDAYS[new Date(Date.UTC(+a.year, +a.month - 1, +a.day)).getUTCDay()];
    return `${+a.month}/${+a.day}（${wd}）${a.hour}:${a.minute}–${b.hour}:${b.minute}`;
  }
  const stamp = (iso) => { const p = parts(iso); return `${+p.month}/${+p.day} ${p.hour}:${p.minute}`; };
  const dayTime = (iso) => {
    const p = parts(iso);
    return `${+p.month}/${+p.day}（${WEEKDAYS[new Date(Date.UTC(+p.year, +p.month - 1, +p.day)).getUTCDay()]}）${p.hour}:${p.minute}`;
  };
  const place = (s) => [s.venue, s.courtNo].filter(Boolean).join(' ');
  // 臨打費：球團設定的價錢（第一個是預設），有兩個以上時申請要選一個
  const fees = () => data.club.casualFees || [];
  const choices = () => fees().length > 1;
  const priceText = (o) => `$${o.amount}${o.label ? ` ${o.label}` : ''}`;
  const feeText = () => (choices() ? `臨打費：${fees().map(priceText).join('／')}` : data.club.casualFee ? `臨打費 $${data.club.casualFee}` : '');
  const live = (a) => a.status === 'pending' || a.status === 'accepted';
  const started = (a) => new Date(a.session.startAt) <= new Date();

  function statusOf(a) {
    if (a.session.status === 'cancelled') return ['這場已取消', 'cancelled'];
    if (a.status === 'pending') return ['等待管理員確認', ''];
    if (a.status === 'declined') return ['管理員婉拒了', 'cancelled'];
    if (a.status === 'withdrawn') return ['已取消', ''];
    const r = a.registration;
    if (!r || r.status === 'cancelled') return ['報名已取消', 'cancelled'];
    return r.status === 'confirmed' ? ['已報名：正取', 'open'] : [`已報名：候補第 ${r.position} 位`, ''];
  }

  function thread(a) {
    if (!a.messages.length) return '<div class="hint">還沒有留言。有問題可以在下面問管理員。</div>';
    return a.messages.map((m) => {
      if (m.author === 'system') return `<div class="msg sys">${esc(m.body)}・${stamp(m.createdAt)}</div>`;
      const who = m.author === 'applicant' ? '你' : '管理員';
      return `<div class="msg${m.author === 'applicant' ? ' me' : ''}"><span class="who">${who}・${stamp(m.createdAt)}</span>${esc(m.body)}</div>`;
    }).join('');
  }

  function appCard(a) {
    const [label, cls] = statusOf(a);
    const canWithdraw = live(a) && !started(a) && a.session.status !== 'cancelled';
    return `
      <section class="card">
        <div class="row"><div class="when">${when(a.session)}</div><span class="badge ${cls}" id="b-${esc(a.id)}">${label}</span></div>
        <div class="meta">${esc(place(a.session))}${a.session.cancelReason ? `・取消原因：${esc(a.session.cancelReason)}` : ''}</div>
        <div class="thread" id="t-${esc(a.id)}">${thread(a)}</div>
        ${live(a) ? `
        <form class="reply" data-form="send" data-id="${esc(a.id)}">
          <textarea name="body" rows="2" maxlength="500" required placeholder="留言給管理員"></textarea>
          <div class="row">
            <button class="primary" type="submit">送出留言</button>
            ${canWithdraw ? `<button type="button" class="small" data-act="withdraw" data-id="${esc(a.id)}" data-accepted="${a.status === 'accepted' ? 1 : ''}">取消${a.status === 'accepted' ? '報名' : '申請'}</button>` : ''}
          </div>
        </form>` : ''}
      </section>`;
  }

  // 連結上的那一場：名額、能不能申請；可以申請（而且還沒申請過）就附上表單
  function sessionCard() {
    const s = data.session;
    if (!s) return '<div class="card empty">找不到這一場，請向球團要新的申請連結。</div>';
    const left = s.capacity - s.confirmed;
    const mine = (data.me?.applications ?? []).some((a) => live(a) && a.session.id === s.id);
    let body;
    if (s.status === 'cancelled') body = `<div class="empty">這一場已取消${s.cancelReason ? `（${esc(s.cancelReason)}）` : ''}。</div>`;
    else if (s.status === 'done' || new Date(s.startAt) <= new Date()) body = '<div class="empty">這一場已經開始了。</div>';
    else if (s.status === 'closed') body = '<div class="empty">這一場已經截止報名。</div>';
    else if (s.status === 'scheduled') {
      // 排程每 5 分鐘才把場次改成報名中，開放時間剛過的幾分鐘內還會是「尚未開放」
      body = new Date(s.regOpenAt) <= new Date()
        ? '<div class="empty">馬上就會開放報名，請過幾分鐘再重新整理。</div>'
        : `<div class="empty">${dayTime(s.regOpenAt)} 開放報名，到時候再打開這個連結申請。</div>`;
    } else if (mine) body = '<div class="hint">你已經申請這一場了，進度和留言在下面。</div>';
    else body = applyForm(!data.me);
    return `
      <section class="card">
        <div class="row"><div class="when">${when(s)}</div>${s.status === 'open' ? `<span class="badge open">${left > 0 ? `剩 ${left} 個名額` : '已滿，可排候補'}</span>` : ''}</div>
        <div class="meta">${esc(place(s))}${feeText() ? `${place(s) ? '・' : ''}${feeText()}` : ''}</div>
        <div style="margin-top:12px">${body}</div>
      </section>`;
  }

  function applyForm(isNew) {
    return `
      <form class="grid" data-form="apply">
        ${isNew ? '<label class="full">你的名字（會出現在名單上）<input name="name" maxlength="20" required autocomplete="name"></label>' : ''}
        ${choices() ? `<label>臨打費<select name="fee" required><option value="">請選擇</option>${fees().map((o) => `<option value="${o.amount}">${esc(priceText(o))}</option>`).join('')}</select></label>` : ''}
        <label${choices() ? '' : ' class="full"'}>程度（可不填）${levelSelect()}</label>
        <div class="full">${levelGuide()}</div>
        <label class="full">想對管理員說的話（可不填）<textarea name="message" rows="3" maxlength="500" placeholder="例如：打球幾年、平常在哪裡打"></textarea></label>
        ${isNew ? '<div class="full hint">送出後在這個頁面和管理員留言，管理員按「確認加入」才算報名成功。不用 LINE；這支手機的瀏覽器會記住你，送出後也會給你一個專屬連結，換手機或清掉瀏覽器資料時用它回來。</div>' : ''}
        <div class="full"><button class="primary" type="submit">送出申請</button></div>
      </form>`;
  }

  function render() {
    document.title = `${data.club.name} 臨時報名申請`;
    $('title').textContent = data.club.name;
    $('subtitle').textContent = data.me ? `臨時報名申請・${data.me.name}` : '臨時報名申請';
    const rules = data.club.rules
      ? `<section class="card"><details ${data.me ? '' : 'open'}><summary>球團規則</summary><div class="note">${esc(data.club.rules)}</div></details></section>`
      : '';
    const apps = data.me?.applications ?? [];
    const top = sessionId ? sessionCard() : data.me ? '' : '<div class="card empty">請向球團要某一場的臨時申請連結。</div>';
    $('app').innerHTML = `${top}${apps.map(appCard).join('')}${rules}${data.me ? `
        <section class="card">
          <h2>你的專屬連結</h2>
          <div class="hint" style="margin-bottom:8px">換手機、換瀏覽器或清掉瀏覽器資料時，用這個連結回來看留言。不要給別人。</div>
          <input id="myLink" readonly value="${esc(myLink())}">
          <div class="actions"><button data-act="copyLink">複製連結</button></div>
        </section>` : ''}`;
    signature = sig();
  }

  // 有沒有新東西：留言、狀態、名額
  const sig = () => JSON.stringify((data.me?.applications ?? []).map((a) => [a.id, a.status, a.registration, a.messages.length, a.session.status]));

  async function load() {
    data = await call(sessionId ? `?s=${encodeURIComponent(sessionId)}` : '');
    if (key && !data.me) forgetKey(); // 金鑰對不上（例如球團重建過）：當成沒申請過
  }

  // 頁面開著時定時更新；正在打字就只換留言和狀態，不重畫表單
  async function poll() {
    if (document.hidden || !data?.me?.applications.some(live)) return;
    try {
      await load();
    } catch {
      return;
    }
    if (sig() === signature) return;
    const typing = [...document.querySelectorAll('textarea, input[name=name]')].some((el) => el.value || el === document.activeElement);
    if (!typing) return render();
    for (const a of data.me?.applications ?? []) {
      const t = $(`t-${a.id}`);
      const b = $(`b-${a.id}`);
      if (t) t.innerHTML = thread(a);
      if (b) [b.textContent, b.className] = [statusOf(a)[0], `badge ${statusOf(a)[1]}`];
    }
    signature = sig();
  }

  async function refresh(msg) {
    await load();
    render();
    if (msg) toast(msg);
  }

  // ---------- 操作 ----------

  document.addEventListener('submit', async (ev) => {
    const form = ev.target.closest('form[data-form]');
    if (!form) return;
    ev.preventDefault();
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    const fd = new FormData(form);
    try {
      if (form.dataset.form === 'apply') {
        const r = await call('', {
          name: fd.get('name'),
          sessionId,
          fee: fd.get('fee') ? Number(fd.get('fee')) : null,
          level: fd.get('level') ? Number(fd.get('level')) : null,
          message: fd.get('message'),
        });
        if (r.key) saveKey(r.key);
        await refresh('已送出申請，請等管理員回覆');
        window.scrollTo(0, 0);
      } else if (form.dataset.form === 'send') {
        await call(`/applications/${encodeURIComponent(form.dataset.id)}/messages`, { body: fd.get('body') });
        await refresh();
      }
    } catch (e) {
      toast(e.message);
      btn.disabled = false;
    }
  });

  document.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('button[data-act]');
    if (!btn) return;
    const d = btn.dataset;
    if (d.act === 'copyLink') {
      const el = $('myLink');
      let ok = false;
      try {
        await navigator.clipboard.writeText(el.value);
        ok = true;
      } catch {
        try { el.select(); ok = document.execCommand('copy'); } catch { /* 下面提示手動複製 */ }
      }
      toast(ok ? '已複製，請存在自己找得到的地方' : '無法自動複製，請長按連結全選後複製');
      return;
    }
    if (d.act === 'withdraw') {
      if (!confirm(d.accepted ? '取消這場的報名？名額會讓給候補的人。' : '取消這筆申請？')) return;
      btn.disabled = true;
      try {
        await call(`/applications/${encodeURIComponent(d.id)}/withdraw`, {});
        await refresh(d.accepted ? '已取消報名' : '已取消申請');
      } catch (e) {
        toast(e.message);
        btn.disabled = false;
      }
    }
  });

  (async () => {
    try {
      if (!clubId) throw new Error('連結缺少球團資訊，請向球團要正確的申請連結');
      key = loadKey();
      if (key) saveKey(key); // 從專屬連結打開：記在這支手機；網址也帶上 #k，方便加入書籤
      await load();
      render();
      setInterval(poll, POLL_MS);
      document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
    } catch (e) {
      $('title').textContent = '無法載入';
      $('app').innerHTML = `<div class="card empty">${esc(e.message)}</div>`;
    }
  })();
})();

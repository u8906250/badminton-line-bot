// 臨時報名申請頁：給不在 LINE 群組裡的人看某一場、打開官方帳號的聊天室申請。網址：apply?club=<球團 id>&s=<場次 id>
// （管理員在「管理 → 場次」每一場的「臨時申請」複製）。這一頁不用登入，也不收資料：按「用 LINE 申請」會打開聊天室、
// 訊息已經打好，送出就是申請，之後的對話、確認結果都在聊天室。規則在後端的 src/apply.ts。

(() => {
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const clubId = params.get('club') || '';
  const sessionId = params.get('s') || '';
  const WEEKDAYS = '日一二三四五六';
  let data = null;

  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => (t.hidden = true), 3000);
  }

  function parts(iso) {
    return Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: data.club.timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]),
    );
  }
  const dayTime = (iso) => {
    const p = parts(iso);
    return `${+p.month}/${+p.day}（${WEEKDAYS[new Date(Date.UTC(+p.year, +p.month - 1, +p.day)).getUTCDay()]}）${p.hour}:${p.minute}`;
  };
  const timeOnly = (iso) => { const p = parts(iso); return `${p.hour}:${p.minute}`; };
  // 臨打費只顯示、不用選：收多少由管理員在點名收費決定（沒改就是第一個價錢）
  const feeText = () => {
    const fees = data.club.casualFees || [];
    if (fees.length > 1) return `臨打費：${fees.map((o) => `$${o.amount}${o.label ? ` ${o.label}` : ''}`).join('／')}`;
    return data.club.casualFee ? `臨打費 $${data.club.casualFee}` : '';
  };

  function body(s) {
    if (s.status === 'cancelled') return `<div class="empty">這一場已取消${s.cancelReason ? `（${esc(s.cancelReason)}）` : ''}。</div>`;
    if (s.status === 'done' || new Date(s.startAt) <= new Date()) return '<div class="empty">這一場已經開始了。</div>';
    if (s.status === 'closed') return '<div class="empty">這一場已經截止報名。</div>';
    if (s.status === 'scheduled') {
      // 排程每 5 分鐘才把場次改成報名中，開放時間剛過的幾分鐘內還會是「尚未開放」
      return new Date(s.regOpenAt) <= new Date()
        ? '<div class="empty">馬上就會開放報名，請過幾分鐘再重新整理。</div>'
        : `<div class="empty">${dayTime(s.regOpenAt)} 開放報名，到時候再打開這個連結申請。</div>`;
    }
    if (!data.lineUrl) return '<div class="empty">暫時連不上 LINE，請過幾分鐘再重新整理。</div>';
    return `
      <a class="button primary" href="${esc(data.lineUrl)}">用 LINE 申請</a>
      <ol class="steps">
        <li>按上面的按鈕，會打開 LINE 聊天室，訊息已經幫你打好。</li>
        <li>直接送出，就完成申請。</li>
        <li>之後在聊天室和管理員對話，確認結果也會傳到那裡。</li>
      </ol>
      <details class="fold">
        <summary>用電腦，或按了沒反應？</summary>
        <div class="hint">用手機打開這個連結最方便。或是在 LINE 搜尋 ID「${esc(data.lineId)}」，把下面這段文字傳給它：</div>
        <input id="applyText" readonly value="${esc(data.text)}" style="margin-top:8px">
        <div class="actions"><button data-act="copy">複製文字</button></div>
      </details>`;
  }

  function render() {
    document.title = `${data.club.name} 臨時報名申請`;
    $('title').textContent = data.club.name;
    const s = data.session;
    const left = s ? s.capacity - s.confirmed : 0;
    const place = s ? [s.venue, s.courtNo].filter(Boolean).join(' ') : '';
    const card = !sessionId
      ? '<div class="card empty">請向球團要某一場的臨時申請連結。</div>'
      : !s
        ? '<div class="card empty">找不到這一場，請向球團要新的申請連結。</div>'
        : `
      <section class="card">
        <div class="row"><div class="when">${dayTime(s.startAt)}–${timeOnly(s.endAt)}</div>${s.status === 'open' ? `<span class="badge open">${left > 0 ? `剩 ${left} 個名額` : '已滿，可排候補'}</span>` : ''}</div>
        <div class="meta">${[esc(place), esc(feeText())].filter(Boolean).join('・')}</div>
        <div style="margin-top:14px">${body(s)}</div>
      </section>`;
    $('app').innerHTML = `${card}${data.club.rules ? `<section class="card"><h2>球團規則</h2><div class="note">${esc(data.club.rules)}</div></section>` : ''}`;
  }

  document.addEventListener('click', async (ev) => {
    if (!ev.target.closest('button[data-act=copy]')) return;
    const el = $('applyText');
    let ok = false;
    try {
      await navigator.clipboard.writeText(el.value);
      ok = true;
    } catch {
      try { el.select(); ok = document.execCommand('copy'); } catch { /* 下面提示手動複製 */ }
    }
    toast(ok ? '已複製' : '無法自動複製，請長按文字全選後複製');
  });

  (async () => {
    try {
      if (!clubId) throw new Error('連結缺少球團資訊，請向球團要正確的申請連結');
      const res = await fetch(`/api/apply/${encodeURIComponent(clubId)}${sessionId ? `?s=${encodeURIComponent(sessionId)}` : ''}`);
      data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '發生錯誤，請稍後再試');
      render();
    } catch (e) {
      $('title').textContent = '無法載入';
      $('app').innerHTML = `<div class="card empty">${esc(e.message)}</div>`;
    }
  })();
})();

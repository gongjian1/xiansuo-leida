/* 企业商务线索雷达 · 前端 */
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const BD_TAGS = ['商务拓展', '合作洽谈', '招商加盟', '销售商机'];
const SRC = { web: '官网', enscan: 'ENScan', amap: '高德' };
// 「填入示例」用的几个官网域名（都能直接爬到联系方式，换成你自己的目标客户即可）
const DEMO_DOMAINS = ['dji.com', 'byd.com', 'anker.com', 'lenovo.com.cn'];
// 存进 localStorage / 发给服务端的高德种子：只留采集要用的字段
const seedOut = c => ({ name: c.name, phones: c.phones, emails: c.emails ?? [], website: c.website ?? '',
  rawAddress: c.rawAddress, district: c.district });

const state = {
  jobId: null, leads: [], es: null, running: false,
  discovered: [], picked: new Set(), dEs: null,
  seeds: new Map(),   // 企业名 -> 高德发现结果（电话/地址/网址）
  discovering: false, amapOk: true,
};

// CSV 公式注入：以 = + - @ 开头的内容在 Excel 里会被当成公式，前面补一个单引号
const csvSafe = v => {
  let t = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(t)) t = "'" + t;
  return `"${t.replace(/"/g, '""')}"`;
};

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* 隐私模式 */ } },
};

/* ---------------- 提示 ---------------- */
function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transform = 'translateX(40px)'; el.style.transition = '.3s'; }, 2600);
  setTimeout(() => el.remove(), 3000);
}

async function copy(text) {
  try {
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
    else {   // 不是 HTTPS 页面时浏览器不开放剪贴板接口，用老办法兜底
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand('copy'); ta.remove();
      if (!ok) throw new Error('copy failed');
    }
    toast('已复制：' + text, 'ok');
  } catch { toast('复制失败，请手动选中复制', 'err'); }
}

/* ---------------- 名单概况 ---------------- */
// 去重：同一家填了两遍只算一家，和服务端处理一致
const getNames = () => [...new Set($('#names').value.split(/[\r\n]+/).map(s => s.trim()).filter(Boolean))];

const MAX_NAMES = 2000;   // 和服务端一致：单次最多 2000 家

// 名单里直接填的官网域名 / 网址（和服务端的判断一致）
const isDomain = s => /^(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,}(:\d+)?(\/\S*)?$/i.test(String(s).trim());

function updateEstimate() {
  const names = getNames(); const n = names.length;
  $('#nameCount').textContent = n > MAX_NAMES ? `${n} 家 · 超过 ${MAX_NAMES}，请分批` : n + ' 家';
  $('#nameCount').style.color = n > MAX_NAMES ? 'var(--err)' : '';
  $('#estSeeds').textContent = names.filter(x => state.seeds.has(x)).length + ' 家';
  $('#estDomains').textContent = names.filter(isDomain).length + ' 家';
  $('#webPagesRow').hidden = !$('#srcWeb').checked;
  if (typeof saveDraft === 'function') saveDraft();
}

async function checkEnscan() {
  const el = $('#enscanState');
  try {
    const s = await (await fetch('/api/enscan/status')).json();
    el.className = 'srcstate ' + (s.ready ? 'ready' : 'miss');
    // 没装时的完整安装说明很长，放到鼠标悬停提示里，界面上只留一句话
    el.textContent = s.ready ? s.hint : (s.binary ? '已找到程序，但服务未启动' : '未安装 · 可选，不影响其他数据源');
    el.title = s.hint;
    if (!s.ready) { $('#srcEnscan').checked = false; $('#srcEnscan').disabled = true; updateEstimate(); }
  } catch { el.textContent = '检测失败'; }
}

/* ---------------- 企业发现（高德） ---------------- */
async function checkAmap() {
  try {
    const s = await (await fetch('/api/amap/status')).json();
    $('#amapState').textContent = s.hasKey ? '已配置' : '未配置 Key';
    $('#amapState').style.color = s.hasKey ? 'var(--ok)' : 'var(--warn)';
    state.amapOk = Boolean(s.hasKey);
    $('#btnDiscover').disabled = !s.hasKey || state.discovering;
  } catch { /* 服务未起，忽略 */ }
}

function startDiscover() {
  if (state.discovering) return;   // 扫描中再按回车 / 再点按钮，不要重复发请求（会白白多耗高德额度）
  const keyword = $('#dKeyword').value.trim();
  const city = $('#dCity').value.trim();
  if (!keyword) { $('#dKeyword').focus(); return toast('请填写行业关键词', 'warn'); }
  if (!city) { $('#dCity').focus(); return toast('请填写城市', 'warn'); }

  state.discovering = true;
  const btn = $('#btnDiscover');
  btn.disabled = true; btn.textContent = '扫描中…';
  switchTab('discover');
  // 扫描过程中，把进度（扫到哪个区了）直接显示在发现结果区，不用去翻日志
  $('#dBar').hidden = $('#dWrap').hidden = true;
  $('#dEmpty').hidden = false;
  $('#dEmpty').querySelector('h3').textContent = `正在扫描「${keyword}」· ${city}…`;
  $('#dEmpty').querySelector('p').textContent = '逐区扫描一个城市通常需要 20–60 秒';

  fetch('/api/discover', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      keyword, city,
      companyOnly: $('#dCompany').checked,
      byDistrict: $('#dByDist').checked,
      limit: 800,
    }),
    signal: AbortSignal.timeout ? AbortSignal.timeout(300000) : undefined,   // 服务端卡住时别让按钮永远停在「扫描中」
  }).then(async res => {
    if (!res.ok || !res.body) {   // 服务端直接报错(非 SSE)时，别静默
      let msg = `服务端错误 ${res.status}`;
      try { msg = (await res.json()).error || msg; } catch { /* 不是 JSON */ }
      throw new Error(msg);
    }
    // 服务端用 SSE 推进度，这里手动读流
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const parts = buf.split('\n\n');
      buf = parts.pop();
      for (const chunk of parts) {
        const line = chunk.split('\n').find(l => l.startsWith('data: '));
        if (!line) continue;
        const ev = JSON.parse(line.slice(6));
        if (ev.t === 'log') $('#dEmpty').querySelector('p').textContent = ev.msg;
        else if (ev.t === 'done') onDiscovered(ev.result, ev.calls);
        else if (ev.t === 'error') discoverFailed(ev.message);
      }
    }
  }).catch(e => discoverFailed(e.name === 'TimeoutError' ? '扫描超过 5 分钟没有结果，请换更具体的关键词或稍后再试' : e.message))
    .finally(() => { state.discovering = false; btn.disabled = !state.amapOk; btn.textContent = '发现企业'; });
}

function discoverFailed(msg) {
  toast('发现失败：' + msg, 'err');
  $('#dEmpty').hidden = false;
  $('#dEmpty').querySelector('h3').textContent = '扫描失败';
  $('#dEmpty').querySelector('p').textContent = msg;
}

function onDiscovered(r, calls) {
  state.discovered = r.companies;
  state.picked = new Set(r.companies.map((_, i) => i));   // 默认全选
  const s = r.stats;
  $('#dStats').innerHTML =
    `<span>${esc(r.city)} · ${esc(r.keyword)}</span>`
    + `<span>发现 <b>${s.kept}</b> 家</span>`
    + `<span>有电话 <b class="hi">${s.withPhone}</b> (${s.phoneRate}%)</span>`
    + `<span>完整企业名 <b>${s.fullName}</b></span>`
    + `<span>高德调用 <b>${calls}</b> 次 · 免费</span>`
    + (s.truncated ? `<span class="warnnote">有 ${s.truncated} 个区域的结果超过高德单次上限（225 条），可能没取全；可以换更具体的关键词再搜</span>` : '')
    + (s.quotaHit ? `<span class="warnnote">高德配额中途用完了，下面只是已取到的一部分（${esc(s.quotaHit)}）</span>` : '');
  renderDiscovered();
  if (!s.kept) {   // 一家都没找到：别让界面还停在「正在扫描…」
    $('#dEmpty').hidden = false;
    $('#dEmpty').querySelector('h3').textContent = '没有找到企业';
    $('#dEmpty').querySelector('p').textContent = '换个关键词试试，或取消「只要公司企业类目」；也可以检查一下城市名';
    return toast('没有找到符合的企业', 'warn');
  }
  toast(`发现 ${s.kept} 家企业，其中 ${s.withPhone} 家带电话`, s.quotaHit || s.truncated ? 'warn' : 'ok');
}

function visibleDiscovered() {
  return state.discovered
    .map((c, i) => ({ ...c, _i: i }))
    .filter(c => (!$('#dOnlyPhone').checked || c.phones.length)
      && (!$('#dOnlyFull').checked || c.isFullName));
}

function renderDiscovered() {
  const rows = visibleDiscovered();
  $('#pillDiscover').textContent = state.discovered.length;
  $('#dEmpty').hidden = state.discovered.length > 0;
  $('#dBar').hidden = $('#dWrap').hidden = state.discovered.length === 0;

  updatePickCount();
  $('#dBody').innerHTML = rows.map(c => `
    <tr class="${state.picked.has(c._i) ? 'picked' : ''}">
      <td><input type="checkbox" data-pick="${c._i}" ${state.picked.has(c._i) ? 'checked' : ''}></td>
      <td><span class="co-name" title="${esc(c.name)}">${esc(c.name)}</span>
        ${c.isFullName ? '<span class="tag ok">完整名</span>' : '<span class="tag dim">简称</span>'}</td>
      <td>${c.phones.length
        ? `<span class="mono copyable" data-copy="${esc(c.phones[0])}">${esc(c.phones[0])}</span>`
        + (c.phones.length > 1 ? `<span class="tag dim">+${c.phones.length - 1}</span>` : '')
        : '<span class="co-sub">—</span>'}</td>
      <td><span class="co-sub">${esc(c.district)}</span></td>
      <td><span class="addr" title="${esc(c.rawAddress)}">${esc(c.rawAddress)}</span></td>
    </tr>`).join('');
}

// 「送入采集」按钮上显示当前选中的数量
function updatePickCount() {
  const n = visibleDiscovered().filter(c => state.picked.has(c._i)).length;
  $('#dSend').textContent = n ? `送入采集（${n}）→` : '送入采集 →';
}

function sendToCollect() {
  const picked = visibleDiscovered().filter(c => state.picked.has(c._i));
  if (!picked.length) return toast('没有选中任何企业', 'warn');
  const cur = getNames();
  // 高德已经拿到的电话/地址/网址随名单一起带走，采集时直接用上
  for (const c of picked) state.seeds.set(c.name, c);
  $('#names').value = [...new Set([...cur, ...picked.map(c => c.name)])].join('\n');
  updateEstimate();
  switchTab('table');
  // 左栏很长：把「目标企业」滚到视野里，让人看到名单已经进来了，下一步直接点底部的「开始采集」
  $('#names').scrollIntoView({ behavior: 'smooth', block: 'center' });
  const withTel = picked.filter(c => c.phones.length).length;
  toast(`已送入 ${picked.length} 家（其中 ${withTel} 家自带电话），点左下角「开始采集」`, 'ok');
}

function exportDiscovered() {
  const rows = visibleDiscovered().filter(c => state.picked.has(c._i));
  if (!rows.length) return toast('没有选中任何企业', 'warn');
  const head = ['企业名称', '电话', '区域', '地址', '类型'];
  const csv = '﻿' + [head.join(','), ...rows.map(c =>
    [c.name, c.phones.join(' / '), c.district, c.rawAddress, c.type].map(csvSafe).join(','))].join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url; a.download = `discover-${Date.now()}.csv`; a.click();
  URL.revokeObjectURL(url);
}

/* ---------------- 采集 ---------------- */
async function start() {
  const names = getNames();
  if (!names.length) { $('#names').focus(); return toast('请先填入企业名称', 'warn'); }
  if (names.length > MAX_NAMES) return toast(`单次最多 ${MAX_NAMES} 家，当前 ${names.length} 家，请分批`, 'warn');

  const body = {
    names,
    options: {
      concurrency: +$('#conc').value,
      useCache: $('#optCache').checked,
      useWeb: $('#srcWeb').checked,
      useEnscan: $('#srcEnscan').checked,
      webMaxPages: +$('#webPages').value,
    },
  };
  // 只带上本次名单里确实存在的种子
  body.seeds = names.map(n => state.seeds.get(n)).filter(Boolean).map(seedOut);

  if (!body.options.useWeb && !body.options.useEnscan && !body.seeds.length)
    return toast('请至少启用一个数据源', 'warn');
  // 既没有高德带来的信息、也没有域名、又没开 ENScan：每一家都会失败，先提醒
  const usable = names.filter(x => state.seeds.has(x) || (body.options.useWeb && isDomain(x))).length;
  if (!usable && !body.options.useEnscan)
    return toast('名单里既没有官网域名，也没有「发现企业」带来的信息。请填官网域名，或先用「发现企业」，或开启 ENScan', 'warn');

  $('#btnStart').disabled = true;   // 防止连点开出两个任务
  let res, j;
  try {
    res = await fetch('/api/jobs', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    j = await res.json();
  } catch { return toast('网络异常，没能开始，请重试', 'err'); }
  finally { $('#btnStart').disabled = false; }
  if (!res.ok) return toast(j.error ?? '创建任务失败', 'err');

  state.jobId = j.id; state.leads = []; state.running = true;
  store.set('xs.job', j.id);
  $('#log').innerHTML = ''; $('#tbody').innerHTML = '';
  $('#sBar').style.width = '0%';
  $('#btnStart').hidden = true; $('#btnStop').hidden = false;
  $('#btnStop').disabled = false; $('#btnStop').textContent = '停止采集';
  $('#empty').hidden = true; $('#tablewrap').hidden = false;
  toast(`已开始采集 ${j.total} 家企业`, 'ok');
  listen(j.id);
}

function listen(id) {
  state.es?.close();
  const es = new EventSource(`/api/jobs/${id}/stream`);
  state.es = es;
  es.onmessage = e => {
    const ev = JSON.parse(e.data);
    if (ev.t === 'log') addLog(ev);
    else if (ev.t === 'progress') { updateStats(ev); scheduleRefresh(); }
    else if (ev.t === 'status') onStatus(ev);
  };
  es.onerror = async () => {
    // 正常结束时服务端会关闭连接，浏览器会自动重连；这里只处理「连接彻底断了」的情况：
    // 比如服务重启了，任务再也不会有进度，界面却一直停在「采集中」，按钮也点不了。
    if (es.readyState !== EventSource.CLOSED || state.es !== es) return;
    const j = await fetchJob(id);
    if (j && j.status !== 'running' && state.running) onStatus({ status: j.status, ok: j.ok, failed: j.failed });
  };
}

async function fetchJob(id) {
  try { const r = await fetch(`/api/jobs/${id}`); return r.ok ? await r.json() : null; } catch { return null; }
}

async function onStatus(ev) {
  if (ev.status === 'done' || ev.status === 'stopped' || ev.status === 'error') {
    state.running = false;
    state.es?.close();
    $('#btnStart').hidden = false; $('#btnStop').hidden = true;
    $('#btnStop').disabled = false; $('#btnStop').textContent = '停止采集';
    await refresh();
    if (ev.status === 'done') toast(`采集完成 · 成功 ${ev.ok} 家 / 失败 ${ev.failed} 家`, 'ok');
    if (ev.status === 'stopped') toast('已停止采集', 'warn');
    if (ev.status === 'error') toast('中断：' + (ev.message ?? '未知错误'), 'err');
  }
}

async function refresh() {
  if (!state.jobId) return;
  const j = await fetchJob(state.jobId);
  if (!j) return;   // 网络抖一下 / 任务暂时取不到：保持现状，别把表格清空
  state.leads = j.results ?? [];
  updateStats(j);
  renderTable();
}

function updateStats(s) {
  $('#sDone').innerHTML = `${s.done ?? 0}<em>/${s.total ?? 0}</em>`;
  $('#sOk').textContent = s.ok ?? 0;
  $('#sPages').textContent = s.webPages ?? 0;
  $('#sBar').style.width = s.total ? `${(s.done / s.total) * 100}%` : '0%';

  // 优先用服务端在 progress 事件里带来的实时累计；没有时(如快照刷新)再从已加载的 leads 现算
  if (s.phones != null || s.mails != null || s.cross != null) {
    $('#sPhone').textContent = s.phones ?? 0;
    $('#sMail').textContent = s.mails ?? 0;
    $('#sCross').textContent = s.cross ?? 0;
    return;
  }
  let phones = 0, mails = 0, cross = 0;
  for (const l of state.leads) {
    phones += l.contacts?.phones?.length ?? 0;
    mails += (l.contacts?.emails ?? []).filter(e => BD_TAGS.includes(e.tag)).length;
    cross += [...(l.contacts?.phones ?? []), ...(l.contacts?.emails ?? [])]
      .filter(x => (x.sources?.length ?? 0) > 1).length;
  }
  $('#sPhone').textContent = phones;
  $('#sMail').textContent = mails;
  $('#sCross').textContent = cross;
}

/* ---------------- 日志 ---------------- */
function addLog(ev) {
  const box = $('#log');
  const near = box.parentElement.scrollTop + box.parentElement.clientHeight > box.parentElement.scrollHeight - 60;
  const d = document.createElement('div');
  d.className = 'log-line lv-' + ev.level;
  d.innerHTML = `<span class="log-t">${new Date(ev.ts).toLocaleTimeString('zh-CN', { hour12: false })}</span>`
    + `<span class="log-n">${esc(ev.name)}</span><span class="log-m">${esc(ev.msg)}</span>`;
  box.appendChild(d);
  while (box.children.length > 1200) box.firstChild.remove();
  if (near) box.parentElement.scrollTop = box.parentElement.scrollHeight;
}

/* ---------------- 线索表 ---------------- */
function visibleLeads() {
  const q = $('#search').value.trim().toLowerCase();
  const onlyBd = $('#fBd').checked;
  let rows = state.leads.filter(l => {
    if (onlyBd && !(l.contacts?.emails ?? []).some(e => BD_TAGS.includes(e.tag))) return false;
    if (!q) return true;
    const hay = [l.name, l.rawName, l.profile?.address, l.profile?.region,
      ...(l.contacts?.phones ?? []).map(p => p.number),
      ...(l.contacts?.emails ?? []).map(e => e.address)].join(' ').toLowerCase();
    return hay.includes(q);
  });
  const sort = $('#fSort').value;
  rows.sort((a, b) => sort === 'name' ? String(a.name ?? '').localeCompare(String(b.name ?? ''), 'zh')
    : sort === 'time' ? (b.collectedAt ?? 0) - (a.collectedAt ?? 0)
      : (b.score?.total ?? -1) - (a.score?.total ?? -1));
  return rows;
}

function renderTable() {
  const rows = visibleLeads();
  $('#pillTable').textContent = rows.length;
  $('#empty').hidden = rows.length > 0 || state.running;
  $('#tablewrap').hidden = rows.length === 0 && !state.running;

  $('#tbody').innerHTML = rows.map((l, i) => {
    if (l.error) return `<tr><td colspan="6" class="err-row">✕ ${esc(l.rawName)} — ${esc(l.error)}</td></tr>`;
    const p = l.contacts?.phones?.[0];
    const bd = (l.contacts?.emails ?? []).filter(e => BD_TAGS.includes(e.tag));
    const mail = bd[0] ?? (l.contacts?.emails ?? []).find(e => !e.negative);
    const addr = l.profile?.address || '';
    const src = (l.sourcesUsed ?? []).map(x => SRC[x] ?? x).join(' + ');
    return `<tr data-i="${state.leads.indexOf(l)}">
      <td><div class="stars">${'★'.repeat(l.score?.stars ?? 0)}${'☆'.repeat(5 - (l.score?.stars ?? 0))}</div>
          <span class="score-n">${l.score?.total ?? '-'}</span></td>
      <td><span class="co-name" title="${esc(l.name)}">${esc(l.name)}</span>
          <span class="co-sub">${l.profile?.region ? esc(l.profile.region) + ' · ' : ''}${esc(src)}</span></td>
      <td>${p ? `<span class="mono copyable" data-copy="${esc(p.number)}">${esc(p.number)}</span>
            <div class="co-sub"><span class="tag cy">${esc(p.tag)}</span>
            ${(p.sources?.length ?? 0) > 1 ? '<span class="tag ok">多源验证</span>' : ''}</div>` : '<span class="co-sub">—</span>'}</td>
      <td>${mail ? `<span class="mono copyable" data-copy="${esc(mail.address)}">${esc(mail.address)}</span>
            <div class="co-sub"><span class="tag ${BD_TAGS.includes(mail.tag) ? 'vi' : 'dim'}">${esc(mail.tag)}</span>
            ${bd.length > 1 ? `<span class="tag dim">+${bd.length - 1}</span>` : ''}</div>` : '<span class="co-sub">—</span>'}</td>
      <td><span class="addr" title="${esc(addr)}">${esc(addr) || '—'}</span></td>
      <td><button class="icon-btn" data-detail="${state.leads.indexOf(l)}" aria-label="查看详情" title="查看详情">›</button></td>
    </tr>`;
  }).join('');
}

/* ---------------- 详情抽屉 ---------------- */
function openDrawer(idx) {
  const l = state.leads[idx];
  if (!l || l.error) return;
  const c = l.contacts ?? {}; const p = l.profile ?? {}; const s = l.score ?? {};

  const srcBadges = sources => (sources ?? []).map(s =>
    `<span class="tag src">${SRC[s] ?? s}</span>`).join('');

  const contactRow = (val, tag, cls, neg, sources) => `
    <div class="citem ${neg ? 'neg' : ''} ${(sources?.length ?? 0) > 1 ? 'cross' : ''}">
      <span class="cv copyable" data-copy="${esc(val)}">${esc(val)}</span>
      <span class="citem-tags">${srcBadges(sources)}<span class="tag ${cls}">${esc(tag)}</span></span>
    </div>`;

  $('#drawerBody').innerHTML = `
    <div class="dhead">
      <button class="dclose" id="dclose" aria-label="关闭">×</button>
      <h3>${esc(l.name)}</h3>
      <div class="dmeta">
        <span class="stars">${'★'.repeat(s.stars ?? 0)}${'☆'.repeat(5 - (s.stars ?? 0))}</span>
        ${(l.sourcesUsed ?? []).map(x => `<span class="tag dim">${esc(SRC[x] ?? x)}</span>`).join('')}
      </div>
    </div>
    <div class="dbody">

      <div class="scorebox">
        <div style="display:flex;align-items:flex-end;gap:12px">
          <span class="big">${s.total ?? 0}</span>
          <span style="color:var(--txt-3);font-size:12px;padding-bottom:6px">线索综合评分 / 100</span>
        </div>
        <div class="sbreak">
          <div><label>可触达性 ${s.reach ?? 0}/60</label><div class="sb"><i style="width:${((s.reach ?? 0) / 60) * 100}%"></i></div></div>
          <div><label>信息丰富度 ${s.rich ?? 0}/15</label><div class="sb"><i style="width:${((s.rich ?? 0) / 15) * 100}%"></i></div></div>
        </div>
      </div>

      ${l.best?.length ? `<div class="dsect"><h4>建议优先触达</h4>
        ${l.best.map(b => contactRow(b.value, b.label, b.type === 'phone' ? 'cy' : b.type === 'email' ? 'vi' : 'ok')).join('')}
      </div>` : ''}

      <div class="dsect"><h4>电话 ${c.phones?.length ? `(${c.phones.length})` : ''}</h4>
        ${c.phones?.length ? c.phones.map(x => contactRow(x.number, x.tag, 'cy', false, x.sources)).join('') : '<small style="color:var(--txt-3)">未获取到电话</small>'}
      </div>

      <div class="dsect"><h4>邮箱 ${c.emails?.length ? `(${c.emails.length})` : ''}</h4>
        ${c.emails?.length ? c.emails.map(x => contactRow(x.address, x.tag,
          BD_TAGS.includes(x.tag) ? 'vi' : 'dim', x.negative, x.sources)).join('')
        : '<small style="color:var(--txt-3)">未获取到邮箱</small>'}
      </div>

      ${c.sites?.length ? `<div class="dsect"><h4>网站 (${c.sites.length})</h4>
        ${c.sites.map(x => contactRow(x.url, x.official ? '官网' : (x.desc || '关联站点'), x.official ? 'ok' : 'dim', false, x.sources)).join('')}
      </div>` : ''}

      ${(c.imWechat?.length || c.imQQ?.length) ? `<div class="dsect"><h4>官网上的即时通讯</h4>
        ${(c.imWechat ?? []).map(w => contactRow(w, '微信号', 'ok', false, ['web'])).join('')}
        ${(c.imQQ ?? []).map(q => contactRow(q, 'QQ', 'cy', false, ['web'])).join('')}
      </div>` : ''}

      ${(c.wechat?.length || c.apps?.length || c.miniApps?.length) ? `<div class="dsect"><h4>线上资产</h4>
        ${(c.wechat ?? []).map(w => contactRow(w.name || w.id, '公众号', 'ok', false, ['enscan'])).join('')}
        ${(c.apps ?? []).map(a => contactRow(a.name, a.type || 'APP', 'cy', false, ['enscan'])).join('')}
        ${(c.miniApps ?? []).map(a => contactRow(a.name, '小程序', 'vi', false, ['enscan'])).join('')}
      </div>` : ''}

      ${(p.address || p.region) ? `<div class="dsect"><h4>地址</h4>
        <dl class="kv">
          ${[['所属区县', p.region], ['地址', p.address]]
            .filter(([, v]) => v).map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}
        </dl>
      </div>` : ''}
    </div>`;

  $('#drawer').classList.add('on'); $('#mask').classList.add('on');
  $('#dclose').onclick = closeDrawer;
}
const closeDrawer = () => { $('#drawer').classList.remove('on'); $('#mask').classList.remove('on'); };

/* ---------------- 事件绑定 ---------------- */
$('#names').addEventListener('input', updateEstimate);
['#srcWeb', '#srcEnscan'].forEach(s =>
  $(s).addEventListener('change', updateEstimate));
$('#webPages').addEventListener('input', e => $('#webPagesVal').textContent = e.target.value);
$('#conc').addEventListener('input', e => $('#concVal').textContent = e.target.value);
$('#btnStart').onclick = start;
$('#btnClear').onclick = () => { $('#names').value = ''; updateEstimate(); };
$('#btnDemo').onclick = () => {
  $('#names').value = DEMO_DOMAINS.join('\n');
  updateEstimate();
};
$('#btnStop').onclick = async () => {
  if (!state.jobId) return;
  // 点停止后，正在处理的几家还要处理完才会真正停，先给个反馈，免得以为没点上
  $('#btnStop').disabled = true; $('#btnStop').textContent = '正在停止…';
  try { await fetch(`/api/jobs/${state.jobId}/stop`, { method: 'POST' }); }
  catch { $('#btnStop').disabled = false; $('#btnStop').textContent = '停止采集'; toast('网络异常，请再点一次', 'err'); }
};
$('#file').addEventListener('change', e => {
  const f = e.target.files[0]; if (!f) return;
  const r = new FileReader();
  r.onload = () => {
    const lines = String(r.result).split(/[\r\n]+/)
      .map(l => l.split(/[,\t;]/)[0].trim().replace(/^["']|["']$/g, ''))
      .filter(l => l && !/^(企业名称|公司名称|name|company)$/i.test(l));
    $('#names').value = lines.join('\n');
    updateEstimate();
    toast(`已导入 ${lines.length} 家企业`, 'ok');
  };
  r.readAsText(f, 'utf-8');
  e.target.value = '';
});

function switchTab(name) {
  $$('.tab').forEach(x => x.classList.toggle('active', x.dataset.tab === name));
  $$('.pane').forEach(x => x.classList.remove('active'));
  $('#pane-' + name).classList.add('active');
  if (name === 'history') loadHistory();
}
$$('.tab').forEach(t => t.onclick = () => switchTab(t.dataset.tab));

$('#btnDiscover').onclick = startDiscover;
['#dKeyword', '#dCity'].forEach(s => $(s).addEventListener('keydown', e => { if (e.key === 'Enter') startDiscover(); }));
$('#dOnlyPhone').addEventListener('change', renderDiscovered);
$('#dOnlyFull').addEventListener('change', renderDiscovered);
$('#dSend').onclick = sendToCollect;
$('#dExport').onclick = exportDiscovered;
$('#dSelAll').onclick = () => {
  const rows = visibleDiscovered();
  const allPicked = rows.every(c => state.picked.has(c._i));
  rows.forEach(c => allPicked ? state.picked.delete(c._i) : state.picked.add(c._i));
  renderDiscovered();
};
$('#dCheckAll').onchange = e => {
  visibleDiscovered().forEach(c => e.target.checked ? state.picked.add(c._i) : state.picked.delete(c._i));
  renderDiscovered();
};
$('#dBody').addEventListener('change', e => {
  const cb = e.target.closest('[data-pick]');
  if (!cb) return;
  const i = +cb.dataset.pick;
  cb.checked ? state.picked.add(i) : state.picked.delete(i);
  cb.closest('tr').classList.toggle('picked', cb.checked);
  updatePickCount();
});

$('#search').addEventListener('input', renderTable);
$('#fSort').addEventListener('change', renderTable);
$('#fBd').addEventListener('change', renderTable);

$$('[data-exp]').forEach(b => b.onclick = () => {
  if (!state.jobId) return toast('还没有可导出的数据', 'warn');
  if (!state.leads.length) return toast('结果为空', 'warn');
  location.href = `/api/jobs/${state.jobId}/export.${b.dataset.exp}`;
});

// 事件委托：复制 / 详情 / 打开历史任务
document.addEventListener('click', async e => {
  const cp = e.target.closest('[data-copy]');
  if (cp) return copy(cp.dataset.copy);

  const dt = e.target.closest('[data-detail]');
  if (dt) return openDrawer(+dt.dataset.detail);

  // 线索表里点一行的任意位置，也打开详情（原来只有最右边的小箭头能点）
  const row = e.target.closest('#tbody tr[data-i]');
  if (row) return openDrawer(+row.dataset.i);

  const op = e.target.closest('[data-open]');
  if (op) { op.disabled = true; await openJob(op.dataset.open); op.disabled = false; }
});

$('#mask').onclick = closeDrawer;
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeDrawer(); });

/* ---------------- 城市快捷 ---------------- */
const CITIES = ['深圳', '广州', '东莞', '佛山', '惠州', '珠海', '杭州', '宁波', '上海', '苏州', '南京', '北京',
  '成都', '重庆', '长沙', '武汉', '郑州', '西安', '青岛', '厦门'];
function markCityChips() {
  const cur = $('#dCity').value.trim();
  $$('#cityChips [data-city]').forEach(b => b.classList.toggle('on', b.dataset.city === cur));
}
$('#cityChips').innerHTML = CITIES.map(c => `<button type="button" class="cchip" data-city="${c}">${c}</button>`).join('');
$('#cityChips').addEventListener('click', e => {
  const b = e.target.closest('[data-city]'); if (!b) return;
  $('#dCity').value = b.dataset.city; markCityChips(); saveDraft();
  $('#dKeyword').value.trim() ? $('#btnDiscover').focus() : $('#dKeyword').focus();
});
$('#dCity').addEventListener('input', markCityChips);

/* ---------------- 记住上次填的内容（刷新页面不丢） ---------------- */
const DRAFT_TEXT = ['#names', '#dKeyword', '#dCity'];
const DRAFT_CHECK = ['#srcWeb', '#srcEnscan', '#optCache', '#dCompany', '#dByDist'];
const DRAFT_RANGE = ['#conc', '#webPages'];
let draftTimer = null;
function saveDraft() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    const d = { text: {}, check: {}, range: {} };
    DRAFT_TEXT.forEach(k => d.text[k] = $(k).value);
    DRAFT_CHECK.forEach(k => d.check[k] = $(k).checked);
    DRAFT_RANGE.forEach(k => d.range[k] = $(k).value);
    store.set('xs.draft', JSON.stringify(d));
    // 高德带来的电话/地址也留着，刷新后「送入采集」带来的电话才不会丢
    store.set('xs.seeds', JSON.stringify([...state.seeds.values()].slice(-2000).map(seedOut)));
  }, 400);
}
function loadDraft() {
  try {
    const d = JSON.parse(store.get('xs.draft') || 'null');
    if (d) {
      for (const [k, v] of Object.entries(d.text ?? {})) if ($(k) && v != null) $(k).value = v;
      for (const [k, v] of Object.entries(d.check ?? {})) if ($(k) && typeof v === 'boolean') $(k).checked = v;
      for (const [k, v] of Object.entries(d.range ?? {})) if ($(k) && v) $(k).value = v;
    }
    for (const c of JSON.parse(store.get('xs.seeds') || '[]')) if (c?.name) state.seeds.set(c.name, c);
  } catch { /* 数据损坏就当没有 */ }
  $('#webPagesVal').textContent = $('#webPages').value;
  $('#concVal').textContent = $('#conc').value;
  if (!$('#dCity').value.trim()) $('#dCity').value = '深圳';
}
[...DRAFT_TEXT, ...DRAFT_CHECK, ...DRAFT_RANGE].forEach(k => {
  $(k).addEventListener('input', saveDraft);
  $(k).addEventListener('change', saveDraft);
});

/* ---------------- 采集中实时刷新、刷新页面后恢复任务 ---------------- */
let liveTimer = null;
function scheduleRefresh() {
  if (liveTimer || !state.running) return;
  // 结果多了以后每次刷新要传的数据也多，拉长间隔
  const delay = state.leads.length > 300 ? 8000 : 3000;
  liveTimer = setTimeout(async () => { liveTimer = null; if (state.running) await refresh(); }, delay);
}

const fmtTime = ts => {
  if (!ts) return '—';
  const d = new Date(ts); const p = n => String(n).padStart(2, '0');
  const same = d.getFullYear() === new Date().getFullYear();
  return `${same ? '' : d.getFullYear() + '-'}${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

/* ---------------- 打开一个任务（刷新后恢复 / 从历史任务打开） ---------------- */
async function openJob(id, { restore = false } = {}) {
  if (!restore && state.running && id !== state.jobId) return toast('当前有任务正在采集，请等它完成或先停止', 'warn');
  const j = await fetchJob(id);
  if (!j) {
    if (restore) store.set('xs.job', null);
    else toast('任务不存在或已被清理', 'err');
    return false;
  }
  state.es?.close();
  state.jobId = id; state.leads = j.results ?? [];
  store.set('xs.job', id);
  $('#log').innerHTML = '';
  updateStats(j); renderTable();
  state.running = j.status === 'running';
  $('#btnStart').hidden = state.running; $('#btnStop').hidden = !state.running;
  $('#btnStop').disabled = false; $('#btnStop').textContent = '停止采集';
  if (state.running) { $('#empty').hidden = true; $('#tablewrap').hidden = false; listen(id); }
  if (restore) {
    if (state.running) toast('已接上正在进行的采集任务', 'ok');
    else if (state.leads.length) toast(`已恢复上次的任务（${state.leads.length} 条结果），更早的在「历史任务」里`, 'ok');
  } else {
    switchTab('table');
    toast(`已打开任务 ${id.slice(0, 6)}（${state.leads.length} 条结果）`, 'ok');
  }
  return true;
}

function restoreJob() {
  const id = store.get('xs.job');
  if (id) openJob(id, { restore: true });
}

/* ---------------- 历史任务 ---------------- */
const JOB_TXT = { running: '进行中', done: '已完成', stopped: '已停止', error: '出错' };

async function loadHistory() {
  let list = [];
  try { list = (await (await fetch('/api/jobs')).json()).jobs ?? []; }
  catch { toast('读取历史任务失败', 'err'); }
  $('#hEmpty').hidden = list.length > 0;
  $('#hWrap').hidden = list.length === 0;
  $('#hBody').innerHTML = list.map(j => {
    const good = j.names.filter(n => !n.includes('�'));   // 早期任务里个别名称编码损坏，跳过
    const label = good.length ? esc(good.join('、')) + (j.total > good.length ? ` 等 ${j.total} 家` : '') : `${j.total} 家企业`;
    return `<tr class="${j.id === state.jobId ? 'hcur' : ''}">
      <td class="nw"><span class="mono">${fmtTime(j.createdAt)}</span></td>
      <td><span class="co-name" title="${label}">${label}</span>
        <span class="co-sub">${j.sources.map(s => `<span class="tag dim">${esc(s)}</span>`).join('')}<span>#${j.id.slice(0, 6)}</span></span></td>
      <td class="nw"><span class="hstat-${j.status}">${JOB_TXT[j.status] ?? esc(j.status)}</span></td>
      <td class="num">${j.total}</td>
      <td class="num nw"><span class="c-ok">${j.ok}</span> / ${j.failed}</td>
      <td class="num">${j.phones}</td>
      <td class="num">${j.mails}</td>
      <td class="num">${j.webPages ?? 0}</td>
      <td class="nw"><button class="btn ghost sm" data-open="${j.id}">打开</button>
        <a class="btn ghost sm" href="/api/jobs/${j.id}/export.xlsx">Excel</a></td>
    </tr>`;
  }).join('');
}

loadDraft();
markCityChips();
updateEstimate();
checkEnscan();
checkAmap();
restoreJob();

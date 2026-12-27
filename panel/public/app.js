let overviewData = null;
let currentFilter = 'all';
let refreshTimer = null;
let otpState = { mode: 'add', accountId: '', sessionId: '', email: '' };
let currentLogTarget = 'doorman';
let cachedLogItems = [];

const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtTime(iso) {
  if (!iso) return '-';
  try {
    return new Date(iso).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return String(iso);
  }
}

function fmtShortTime(iso) {
  if (!iso) return '-';
  try {
    return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false });
  } catch {
    return String(iso);
  }
}

function toast(msg, type = 'info') {
  const stack = $('toastStack');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  stack.appendChild(el);
  setTimeout(() => { el.remove(); }, 4200);
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `请求失败 HTTP ${res.status}`);
  }
  return data;
}

function cardSeverity(acc) {
  if (acc.health?.state === 'blocked') return 'bad';
  if (acc.health?.state === 'ok' && acc.hasSession) return 'ok';
  return 'warn';
}

function renderStatusChip(acc) {
  const h = acc.health || {};
  if (h.state === 'blocked') {
    return `<span class="chip chip-bad"><span class="status-dot"></span>登录熔断</span>`;
  }
  if (h.state === 'ok' && acc.hasSession) {
    return `<span class="chip chip-ok"><span class="status-dot"></span>正常在线</span>`;
  }
  if (!acc.hasSession) {
    return `<span class="chip chip-bad"><span class="status-dot"></span>会话缺失</span>`;
  }
  if (h.state === 'stale') {
    return `<span class="chip chip-warn"><span class="status-dot"></span>心跳异常</span>`;
  }
  return `<span class="chip chip-warn"><span class="status-dot"></span>状态未知</span>`;
}

function renderOverview() {
  if (!overviewData) return;
  const d = overviewData;

  $('hostBadge').textContent = d.host || '宿主机';
  const dmRunning = Boolean(d.doorman.pid);
  $('doormanPill').innerHTML = dmRunning
    ? `<span class="chip chip-ok"><span class="status-dot"></span>飞书门童在线 · PID ${d.doorman.pid}</span>`
    : `<span class="chip chip-bad"><span class="status-dot"></span>飞书门童离线</span>`;

  $('proxyPill').innerHTML = !d.doorman.proxy
    ? `<span class="chip chip-ok"><span class="status-dot"></span>直连模式</span>`
    : d.doorman.proxyOk
      ? `<span class="chip chip-ok"><span class="status-dot"></span>代理 ${esc(d.doorman.proxy)}</span>`
      : `<span class="chip chip-bad"><span class="status-dot"></span>代理异常 ${esc(d.doorman.proxy)}</span>`;

  $('refreshMeta').textContent = `更新于 ${fmtShortTime(d.now)}`;

  $('kpiTotal').textContent = d.summary.total;
  $('kpiBots').textContent = `飞书机器人 ${d.doorman.botsCount} 个`;
  $('kpiOk').textContent = d.summary.ok;
  $('kpiWarn').textContent = d.summary.warn;
  $('kpiBlocked').textContent = d.summary.blocked;
  $('kpiCycle').textContent = `${d.doorman.periodicWakeMinutes} 分钟`;
  $('kpiLastEvent').textContent = `最近门童活动：${fmtShortTime(d.doorman.lastEventAt)}`;

  const list = (d.accounts || []).filter((acc) => {
    const sev = cardSeverity(acc);
    if (currentFilter === 'ok') return sev === 'ok';
    if (currentFilter === 'issue') return sev !== 'ok';
    return true;
  });

  const grid = $('accountGrid');
  if (list.length === 0) {
    grid.innerHTML = `<div class="empty-box">当前筛选条件下没有账号</div>`;
    return;
  }

  grid.innerHTML = list.map((acc) => {
    const sev = cardSeverity(acc);
    const primaryAlias = acc.aliases?.[0] || acc.id;
    const extraAliases = (acc.aliases || []).filter((a) => a !== primaryAlias && a !== acc.id);
    const h = acc.health || {};

    let hbText = '无日志';
    if (h.state === 'ok') hbText = `${h.ageSec}秒前心跳`;
    else if (h.state === 'blocked') hbText = `已熔断 (${h.reason || 'LOGIN_BLOCKED'})`;
    else if (h.state === 'stale') hbText = h.ageSec !== null ? `超时 ${h.ageSec}秒 (${h.lastEvent || '-'})` : `无心跳 (${h.lastEvent || '-'})`;
    if (acc.launchd?.pid) hbText += ` · PID ${acc.launchd.pid}`;
    else if (!acc.launchd?.plistExists) hbText += ' · 未装守护';
    else hbText += ' · 守护未运行';

    const sessText = acc.hasSession
      ? `有效 (${acc.vmId ? `VM ${acc.vmId.slice(0, 12)}` : '待补 vmId'})`
      : '缺失（需验证码登录）';

    let wakeText = '尚未触发';
    if (acc.lastWake) {
      const st = acc.lastWake.ok ? '成功' : (acc.lastWake.blocked ? '熔断跳过' : '失败');
      const streak = !acc.lastWake.ok && acc.failStreak > 1 ? ` · 连败${acc.failStreak}次` : '';
      wakeText = `${st} · ${fmtShortTime(acc.lastWake.at)}${streak}`;
    }

    const errMsg = h.state === 'blocked'
      ? `熔断原因：${h.reason || 'LOGIN_BLOCKED'}${h.at ? ` (${fmtTime(h.at)})` : ''}`
      : (acc.lastWake && !acc.lastWake.ok && acc.lastWake.error
        ? `最近敲门错误：${acc.lastWake.error}`
        : (h.state !== 'ok' && h.lastErrorMsg ? `守护异常：${h.lastErrorMsg}` : ''));

    return `
      <article class="acc-card state-${sev}">
        <div class="acc-head">
          <div>
            <div class="acc-title-row">
              <span class="acc-alias">${esc(primaryAlias)}</span>
              <span class="acc-id">${esc(acc.id)}</span>
              ${extraAliases.length ? `<span class="acc-aliases-extra">别名: ${esc(extraAliases.join(' / '))}</span>` : ''}
            </div>
          </div>
          ${renderStatusChip(acc)}
        </div>

        <div class="acc-metrics">
          <div class="metric-row">
            <span class="metric-k">自动审批守护</span>
            <span class="metric-v" title="${esc(hbText)}">${esc(hbText)}</span>
          </div>
          <div class="metric-row">
            <span class="metric-k">会话与沙箱</span>
            <span class="metric-v" title="${esc(sessText)}">${esc(sessText)}</span>
          </div>
          <div class="metric-row">
            <span class="metric-k">最近敲门</span>
            <span class="metric-v" title="${esc(wakeText)}">${esc(wakeText)}</span>
          </div>
          <div class="metric-row">
            <span class="metric-k">定时敲门</span>
            <span class="metric-v">${acc.autoWake ? '已开启' : '已关闭'}</span>
          </div>
        </div>

        ${errMsg ? `<div class="error-banner">${esc(errMsg)}</div>` : ''}

        <div class="acc-actions">
          <button class="btn btn-primary btn-sm" data-act="wake" data-id="${esc(acc.id)}">立即敲门</button>
          <button class="btn btn-ghost btn-sm" data-act="approve" data-id="${esc(acc.id)}">放行一次</button>
          <button class="btn btn-ghost btn-sm" data-act="relogin" data-id="${esc(acc.id)}">验证码重登</button>
          <button class="btn btn-ghost btn-sm" data-act="logs" data-id="${esc(acc.id)}">日志</button>
          <button class="btn btn-ghost btn-sm" data-act="toggle" data-id="${esc(acc.id)}">${acc.autoWake ? '关定时' : '开定时'}</button>
          <button class="btn btn-ghost btn-sm" data-act="restart" data-id="${esc(acc.id)}">重启守护</button>
          <span class="spacer"></span>
          <button class="btn btn-danger-ghost btn-sm" data-act="remove" data-id="${esc(acc.id)}">移除</button>
        </div>
      </article>
    `;
  }).join('');
}

async function fetchOverview(silent = false) {
  try {
    overviewData = await api('/api/overview');
    renderOverview();
  } catch (err) {
    if (!silent) toast(`刷新失败: ${err.message}`, 'err');
  }
}

// ── Account Actions ──
async function handleCardClick(e) {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  const id = btn.dataset.id;

  if (act === 'logs') {
    openLogDrawer(id);
    return;
  }
  if (act === 'relogin') {
    openOtpModal('relogin', id);
    return;
  }

  btn.disabled = true;
  try {
    if (act === 'wake') {
      toast(`正在敲门唤醒 ${id}...`);
      const r = await api(`/api/accounts/${encodeURIComponent(id)}/wake`, { method: 'POST' });
      toast(r.output || `${id} 敲门完成`, 'ok');
    } else if (act === 'approve') {
      toast(`正在触发 ${id} 放行检查...`);
      const r = await api(`/api/accounts/${encodeURIComponent(id)}/approve-once`, { method: 'POST' });
      toast(`${id} 放行执行完成`, 'ok');
    } else if (act === 'toggle') {
      const r = await api(`/api/accounts/${encodeURIComponent(id)}/toggle-autowake`, { method: 'POST' });
      toast(`${id} 定时敲门已${r.autoWake ? '开启' : '关闭'}`, 'ok');
    } else if (act === 'restart') {
      await api(`/api/accounts/${encodeURIComponent(id)}/restart-daemon`, { method: 'POST' });
      toast(`${id} 守护进程已重启`, 'ok');
    } else if (act === 'remove') {
      if (!confirm(`确定将 "${id}" 从门童移除并停用其守护吗？\n（本地账号目录和历史文件会保留，不会物理删除）`)) {
        return;
      }
      const r = await api(`/api/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
      toast(r.note || `已移除 ${id}`, 'ok');
    }
    await fetchOverview(true);
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    btn.disabled = false;
  }
}

// ── OTP Add / Relogin Modal ──
function openOtpModal(mode, accountId = '') {
  otpState = { mode, accountId, sessionId: '', email: '' };
  $('inpEmail').value = '';
  $('inpCode').value = '';
  $('otpSendHint').textContent = '';
  $('otpSendHint').className = 'field-hint';
  $('modalResult').className = 'result-box hidden';
  $('modalResult').innerHTML = '';
  $('btnConfirmOtp').disabled = true;
  $('btnSendOtp').disabled = false;
  $('btnSendOtp').textContent = '发送验证码';

  if (mode === 'relogin') {
    $('modalTitle').textContent = `重新登录并续期：${accountId}`;
    $('modalDesc').textContent = '输入该账号的 Muse 邮箱和收到的 6 位验证码，直接覆盖刷新 cookies.json 并清除熔断标记';
    $('addOnlyFields').classList.add('hidden');
    $('addOnlyOpts').classList.add('hidden');
    $('btnConfirmOtp').textContent = '验证并刷新会话';
  } else {
    const nextNum = overviewData?.nextSuggestedNumber || 1;
    $('modalTitle').textContent = '添加 Muse 账号到门童';
    $('modalDesc').textContent = '纯 HTTP 邮箱验证码登录，无需打开浏览器，验证通过后自动加入门童并启动守护';
    $('addOnlyFields').classList.remove('hidden');
    $('addOnlyOpts').classList.remove('hidden');
    $('inpAlias').value = `${nextNum}号`;
    $('inpAccountId').value = '';
    $('chkAutoWake').checked = true;
    $('chkEnableDaemon').checked = true;
    $('btnConfirmOtp').textContent = '验证并加入门童';
  }

  $('otpModal').classList.remove('hidden');
  setTimeout(() => $('inpEmail').focus(), 50);
}

function closeOtpModal() {
  $('otpModal').classList.add('hidden');
}

async function onSendOtp() {
  const email = $('inpEmail').value.trim();
  if (!email || !email.includes('@')) {
    $('otpSendHint').textContent = '请先输入有效的邮箱地址';
    $('otpSendHint').className = 'field-hint err';
    return;
  }
  if (otpState.mode === 'add' && !$('inpAccountId').value.trim()) {
    const prefix = email.split('@')[0].replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24);
    if (prefix.length >= 2) $('inpAccountId').value = prefix;
  }

  $('btnSendOtp').disabled = true;
  $('btnSendOtp').textContent = '发送中...';
  $('otpSendHint').textContent = '正在通过宿主机网络向 muse.ai 请求验证码...';
  $('otpSendHint').className = 'field-hint';
  $('modalResult').className = 'result-box hidden';

  try {
    const r = await api('/api/otp/send', { method: 'POST', body: JSON.stringify({ email }) });
    otpState.sessionId = r.sessionId;
    otpState.email = r.email;
    $('otpSendHint').textContent = `验证码已发送到 ${r.email}，请查收并输入 6 位数字`;
    $('otpSendHint').className = 'field-hint ok';
    $('btnConfirmOtp').disabled = false;
    $('inpCode').focus();
  } catch (err) {
    $('otpSendHint').textContent = err.message;
    $('otpSendHint').className = 'field-hint err';
  } finally {
    $('btnSendOtp').disabled = false;
    $('btnSendOtp').textContent = '重新发送';
  }
}

async function onConfirmOtp() {
  const code = $('inpCode').value.replace(/\s+/g, '');
  if (!otpState.sessionId) {
    toast('请先点击发送验证码', 'err');
    return;
  }
  if (!/^\d{6}$/.test(code)) {
    toast('请输入 6 位数字验证码', 'err');
    return;
  }

  $('btnConfirmOtp').disabled = true;
  const origText = $('btnConfirmOtp').textContent;
  $('btnConfirmOtp').textContent = '正在验证并接入...';
  $('modalResult').className = 'result-box';
  $('modalResult').textContent = '正在校验验证码、拉取会话并配置门童...';

  try {
    const payload = {
      sessionId: otpState.sessionId,
      code,
      mode: otpState.mode,
      accountId: otpState.mode === 'relogin' ? otpState.accountId : $('inpAccountId').value.trim(),
      aliases: otpState.mode === 'add' ? $('inpAlias').value.trim() : undefined,
      autoWake: $('chkAutoWake').checked,
      enableDaemon: $('chkEnableDaemon').checked,
    };
    const r = await api('/api/otp/confirm', { method: 'POST', body: JSON.stringify(payload) });
    $('modalResult').className = 'result-box ok';
    $('modalResult').innerHTML = `<strong>${esc(r.accountId)} 接入成功</strong><ul>${(r.steps || []).map((s) => `<li>${esc(s)}</li>`).join('')}</ul>`;
    toast(`${r.accountId} 已完成${otpState.mode === 'relogin' ? '会话刷新' : '添加并启动'}`, 'ok');
    otpState.sessionId = '';
    await fetchOverview(true);
  } catch (err) {
    $('modalResult').className = 'result-box err';
    $('modalResult').textContent = err.message;
    $('btnConfirmOtp').disabled = false;
  } finally {
    $('btnConfirmOtp').textContent = origText;
  }
}

// ── Log Drawer ──
function openLogDrawer(target = 'doorman') {
  currentLogTarget = target;
  $('logDrawer').classList.remove('hidden');
  renderDrawerTabs();
  loadLogs();
}

function closeLogDrawer() {
  $('logDrawer').classList.add('hidden');
}

function renderDrawerTabs() {
  const tabs = [
    { id: 'doorman', label: '飞书门童' },
    { id: 'doorman-stderr', label: '门童 stderr' },
    ...((overviewData?.accounts || []).map((a) => ({ id: a.id, label: a.aliases?.[0] ? `${a.aliases[0]} (${a.id})` : a.id }))),
  ];
  $('drawerTabs').innerHTML = tabs.map((t) =>
    `<button class="tab ${t.id === currentLogTarget ? 'active' : ''}" data-log-target="${esc(t.id)}">${esc(t.label)}</button>`
  ).join('');
}

function renderLogRows() {
  const onlyErr = $('chkOnlyErrors').checked;
  const rows = onlyErr ? cachedLogItems.filter((x) => x.level === 'error' || x.level === 'warn') : cachedLogItems;
  if (rows.length === 0) {
    $('logList').innerHTML = `<div style="color:#94a3b8;padding:24px;text-align:center;">暂无匹配的日志记录</div>`;
    return;
  }
  $('logList').innerHTML = rows.map((item) => `
    <div class="log-row lvl-${esc(item.level)}">
      <div class="log-meta">
        <span class="log-ev">${esc(item.event)}</span>
        <span>${item.ts ? esc(fmtTime(item.ts)) : ''}</span>
      </div>
      <div>${esc(item.raw)}</div>
    </div>
  `).join('');
}

async function loadLogs() {
  $('drawerTitle').textContent = currentLogTarget === 'doorman' ? '飞书门童日志' : `运行日志 · ${currentLogTarget}`;
  $('drawerSub').textContent = '加载中...';
  try {
    const r = await api(`/api/logs?target=${encodeURIComponent(currentLogTarget)}&lines=100`);
    cachedLogItems = r.items || [];
    $('drawerSub').textContent = `${r.filePath} · 最近 ${r.count} 条（最新在最上）`;
    renderLogRows();
  } catch (err) {
    $('drawerSub').textContent = err.message;
    $('logList').innerHTML = `<div class="log-row lvl-error">${esc(err.message)}</div>`;
  }
}

// ── Wiring ──
function resetAutoRefresh() {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
  if ($('autoRefreshChk').checked) {
    refreshTimer = setInterval(() => fetchOverview(true), 10000);
  }
}

$('btnRefresh').addEventListener('click', () => fetchOverview(false));
$('autoRefreshChk').addEventListener('change', resetAutoRefresh);
$('btnDoormanLog').addEventListener('click', () => openLogDrawer('doorman'));
$('btnOpenAdd').addEventListener('click', () => openOtpModal('add'));
$('btnCloseModal').addEventListener('click', closeOtpModal);
$('btnCancelModal').addEventListener('click', closeOtpModal);
$('btnSendOtp').addEventListener('click', onSendOtp);
$('btnConfirmOtp').addEventListener('click', onConfirmOtp);
$('btnCloseDrawer').addEventListener('click', closeLogDrawer);
$('btnReloadLog').addEventListener('click', loadLogs);
$('chkOnlyErrors').addEventListener('change', renderLogRows);
$('accountGrid').addEventListener('click', handleCardClick);

$('filterTabs').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-filter]');
  if (!btn) return;
  currentFilter = btn.dataset.filter;
  for (const b of $('filterTabs').querySelectorAll('.tab')) b.classList.toggle('active', b === btn);
  renderOverview();
});

$('drawerTabs').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-log-target]');
  if (!btn) return;
  currentLogTarget = btn.dataset.logTarget;
  renderDrawerTabs();
  loadLogs();
});

$('btnWakeAll').addEventListener('click', async () => {
  const btn = $('btnWakeAll');
  btn.disabled = true;
  try {
    toast('正在唤醒全部 Muse 账号...');
    const r = await api('/api/accounts/all/wake', { method: 'POST' });
    toast('全部唤醒执行完成', 'ok');
    await fetchOverview(true);
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    btn.disabled = false;
  }
});

$('btnRestartDoorman').addEventListener('click', async () => {
  if (!confirm('确定重启宿主机上的飞书门童进程吗？')) return;
  const btn = $('btnRestartDoorman');
  btn.disabled = true;
  try {
    await api('/api/doorman/restart', { method: 'POST' });
    toast('飞书门童已重启', 'ok');
    setTimeout(() => fetchOverview(true), 1500);
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    btn.disabled = false;
  }
});

$('inpCode').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !$('btnConfirmOtp').disabled) onConfirmOtp();
});

fetchOverview(false);
resetAutoRefresh();

/* HeteroFleet AI 算力管理平台 · 控制台前端（原生 JS，无构建依赖，全部接口来自 /cp 与 /v1 真实后端） */
const S = { role: 'user', user: 'zhangwei', me: null, route: 'home', cache: {} };

const $ = (id) => document.getElementById(id);
const h = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (n) => Number(n || 0).toLocaleString('zh-CN');
const fmt = (s) => {
  if (!s) return '—';
  const d = new Date(s);
  if (isNaN(d)) return String(s).slice(0, 16);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
const badge = (text, kind = 'b-muted') => `<span class="badge ${kind}">${h(text)}</span>`;

const TYPE_LABEL = { knowledge_base: '知识库', agent: 'Agent', inference: '模型推理', training: '模型微调', external_system: '外部业务系统' };
const TASK_LABEL = { inference: '模型推理', kb_qa: '知识库问答', agent: 'Agent 执行', training: '模型微调' };
const TASK_STATE = {
  SUBMITTED: ['已提交', 'b-muted'], PENDING: ['排队中', 'b-warn'], QUOTA_LOCKED: ['配额锁定', 'b-info'],
  PROVISIONING: ['下发中', 'b-info'], ACTIVE: ['运行中', 'b-ok'], RELEASED: ['已完成', 'b-muted'],
  CANCELLED: ['已取消', 'b-muted'], FAILED: ['失败', 'b-bad'], INTERRUPTED: ['已中断', 'b-warn'], EXPIRED: ['已超时', 'b-warn'],
};
const QSTATE = { active: ['生效', 'b-ok'], notifying: ['待续期', 'b-warn'], frozen: ['已冻结', 'b-bad'], draining: ['排空中', 'b-warn'], expired: ['已过期', 'b-muted'] };
const DSTATE = { healthy: ['健康', 'b-ok'], suspect: ['观察', 'b-warn'], isolated: ['隔离', 'b-bad'], maintenance: ['维护', 'b-info'], offline: ['离线', 'b-bad'], pending: ['待验收', 'b-warn'], retired: ['退役', 'b-muted'] };
const NSTATE = { active: ['生效', 'b-ok'], pending: ['待验收', 'b-warn'], maintenance: ['维护', 'b-info'], offline: ['离线', 'b-bad'], retired: ['退役', 'b-muted'] };
const RSTATE = { pending: ['待审批', 'b-warn'], approved: ['已通过', 'b-ok'], rejected: ['已驳回', 'b-bad'], revoked: ['已收回', 'b-muted'], expired: ['已过期', 'b-muted'] };
const CLEARANCE = { 1: '内部', 2: '秘密' };

async function api(method, path, body) {
  const headers = { 'X-Role': S.role === 'admin' ? 'admin' : 'user', 'X-User': S.user };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  let data = null;
  try { data = await r.json(); } catch (e) { data = null; }
  if (!r.ok) {
    const d = data && data.detail;
    const msg = typeof d === 'string' ? d : (d && d.message) || `请求失败（${r.status}）`;
    const err = new Error(msg); err.status = r.status; err.data = data; throw err;
  }
  return data;
}
function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(window._tt); window._tt = setTimeout(() => t.classList.remove('show'), 2600);
}
function modal(title, bodyHtml, footerHtml, wide) {
  $('modalRoot').innerHTML = `<div class="modal-mask" onclick="if(event.target===this)closeModal()">
    <div class="modal ${wide ? 'wide' : ''}"><div class="modal-h"><h3>${h(title)}</h3><button class="modal-x" onclick="closeModal()">×</button></div>
    <div class="modal-b">${bodyHtml}</div>${footerHtml ? `<div class="modal-f">${footerHtml}</div>` : ''}</div></div>`;
}
function closeModal() { $('modalRoot').innerHTML = ''; }
// 企业级危险操作确认：结构化影响预览 + 二次确认，替代浏览器原生 confirm
// opts: { title, desc, impacts:[str], danger:true, confirmText, onConfirm }
function confirmAction(opts) {
  const impacts = (opts.impacts || []).map((s) => `<li>${s}</li>`).join('');
  const body = `${opts.desc ? `<div class="note">${opts.desc}</div>` : ''}
    ${impacts ? `<div class="ca-label">操作影响</div><ul class="ca-list">${impacts}</ul>` : ''}
    ${opts.danger ? `<div class="ca-warn">⚠ 此操作不可直接撤销，请确认影响范围后继续。</div>` : ''}`;
  const okCls = opts.danger ? 'btn btn-danger' : 'btn btn-primary';
  modal(opts.title || '请确认', body,
    `<button class="btn" onclick="closeModal()">取消</button><button class="${okCls}" id="caOk">${opts.confirmText || '确认执行'}</button>`);
  $('caOk').onclick = async () => { closeModal(); await opts.onConfirm(); };
}
function pageHead(title, desc, actions = '') {
  return `<div class="page-head"><div class="page-title"><h1>${h(title)}</h1><p>${desc}</p></div><div class="head-actions">${actions}</div></div>`;
}
function emptyRow(cols, text = '暂无数据') { return `<tr><td colspan="${cols}"><div class="empty">${text}</div></td></tr>`; }

// ---------------- 导航 ----------------
const NAV_USER = [
  { group: '用户工作台' },
  { route: 'home', label: '工作台首页', ic: '⌂' }, { route: 'newtask', label: '新建任务', ic: '＋' },
  { route: 'tasks', label: '我的任务', ic: '≡' }, { route: 'quota', label: '算力申请', ic: '◈' },
  { route: 'usage', label: '我的用量', ic: '▦' }, { route: 'kb', label: '知识库', ic: '▤' },
  { route: 'agent', label: '我的 Agent', ic: '◎' },
];
const TITLES = {
  home: '工作台首页', newtask: '新建任务', tasks: '我的任务', quota: '算力申请', usage: '我的用量', kb: '知识库', agent: '我的 Agent',
  models: '模型管理', deploy: '模型部署', apps: '业务应用', 'pool-quota': '配额视图', queues: '队列管理',
  approval: '审批管理', routes: '模型路由配置', users: '用户与部门', audit: '审计日志',
  'monitor/overview': '资源池监控 / 集群概览', 'monitor/nodes': '资源池监控 / 节点管理',
  'monitor/accelerators': '资源池监控 / 算力管理', 'monitor/workloads': '资源池监控 / 工作负载',
};
const ADMIN_ONLY = ['models', 'deploy', 'apps', 'pool-quota', 'queues', 'approval', 'routes', 'users', 'audit',
  'monitor/overview', 'monitor/nodes', 'monitor/accelerators', 'monitor/workloads'];
const USER_ONLY = ['home', 'newtask', 'tasks', 'quota', 'usage', 'kb', 'agent'];
const MONITOR_PAGES = ['overview', 'nodes', 'accelerators', 'workloads'];
const MONITOR_LABEL = { overview: '集群概览', nodes: '节点管理', accelerators: '算力管理', workloads: '工作负载' };

function buildNav(active) {
  if (String(active || '').startsWith('monitor/')) active = active.split('/').slice(0, 2).join('/');
  if (String(active || '').startsWith('routes/')) active = 'routes';
  if (S.role === 'admin') {
    $('nav').innerHTML = `<div class="nav-group">管理后台</div>
      <div class="nav-item ${active === 'models' ? 'active' : ''}" onclick="go('models')"><span class="ic">▣</span>模型管理</div>
      <div class="nav-item ${active === 'deploy' ? 'active' : ''}" onclick="go('deploy')"><span class="ic">◫</span>模型部署</div>
      <div class="nav-item ${active === 'apps' ? 'active' : ''}" onclick="go('apps')"><span class="ic">◉</span>业务应用</div>
      <div class="nav-parent">资源池监控<span class="tag">实时</span></div>
      ${MONITOR_PAGES.map((p) => `<div class="nav-item nav-sub ${active === 'monitor/' + p ? 'active' : ''}" onclick="go('monitor/${p}')">${MONITOR_LABEL[p]}</div>`).join('')}
      <div class="nav-item nav-sub ${active === 'pool-quota' ? 'active' : ''}" onclick="go('pool-quota')">配额视图</div>
      <div class="nav-item ${active === 'queues' ? 'active' : ''}" onclick="go('queues')"><span class="ic">≋</span>队列管理</div>
      <div class="nav-item ${active === 'approval' ? 'active' : ''}" onclick="go('approval')"><span class="ic">✓</span>审批管理</div>
      <div class="nav-item ${active === 'routes' ? 'active' : ''}" onclick="go('routes')"><span class="ic">⇄</span>模型路由配置</div>
      <div class="nav-item ${active === 'users' ? 'active' : ''}" onclick="go('users')"><span class="ic">☰</span>用户与部门</div>
      <div class="nav-item ${active === 'audit' ? 'active' : ''}" onclick="go('audit')"><span class="ic">✎</span>审计日志</div>`;
  } else {
    $('nav').innerHTML = NAV_USER.map((n) => {
      if (n.group) return `<div class="nav-group">${n.group}</div>`;
      return `<div class="nav-item ${active === n.route ? 'active' : ''}" onclick="go('${n.route}')"><span class="ic">${n.ic}</span>${n.label}</div>`;
    }).join('');
  }
}
function go(route) { location.hash = '#/' + route; }
function switchIdentity(val) {
  if (val === 'admin') { S.role = 'admin'; S.user = 'admin'; } else { S.role = 'user'; S.user = val; }
  const cur = currentRoute();
  const curBase = cur.startsWith('routes/') ? 'routes' : cur;
  if (S.role === 'user' && ADMIN_ONLY.includes(curBase)) go('home');
  else if (S.role === 'admin' && USER_ONLY.includes(curBase)) go('pool-quota');
  else if (S.role === 'admin' && (cur === 'home' || !cur)) go('pool-quota');
  else render();
}
function currentRoute() {
  let r = location.hash.replace(/^#\/?/, '');
  if (!r) r = S.role === 'admin' ? 'pool-quota' : 'home';
  return r;
}

// ---------------- 渲染入口 ----------------
const PAGES = {
  home: pageHome, newtask: pageNewTask, tasks: pageTasks, quota: pageQuota, usage: pageUsage, kb: pageKb, agent: pageAgent,
  models: pageModels, deploy: pageDeploy, apps: pageApps, 'pool-quota': pagePoolQuota, queues: pageQueues,
  approval: pageApproval, routes: pageRoutes, users: pageUsers, audit: pageAudit,
  'monitor/overview': pageMonOverview, 'monitor/nodes': pageMonNodes,
  'monitor/accelerators': pageMonAccelerators, 'monitor/workloads': pageMonWorkloads,
};
async function render() {
  let route = currentRoute();
  let pageFn = PAGES[route];
  if (!pageFn) {
    if (/^routes\/(new|edit\/[^/]+)$/.test(route)) pageFn = pageRouteForm;
    else if (/^monitor\/nodes\/[^/]+$/.test(route)) pageFn = pageMonNodeDetail;
    else if (/^monitor\/accelerators\/[^/]+$/.test(route)) pageFn = pageMonAccDetail;
    else if (/^monitor\/workloads\/[^/]+\/containers\/[^/]+$/.test(route)) pageFn = pageMonContainerDetail;
    else if (/^monitor\/workloads\/[^/]+$/.test(route)) pageFn = pageMonWorkloadDetail;
  }
  if (!pageFn) { go(S.role === 'admin' ? 'pool-quota' : 'home'); return; }
  const routeBase = route.startsWith('routes/') ? 'routes' : route;
  if (S.role === 'user' && (ADMIN_ONLY.includes(routeBase) || route.startsWith('monitor/'))) { go('home'); return; }
  if (S.role === 'admin' && USER_ONLY.includes(routeBase)) { go('pool-quota'); return; }
  const sameRoute = S.route === route;
  const keepTop = sameRoute ? $('view').scrollTop : 0;
  S.route = route;
  buildNav(route);
  $('crumb').innerHTML = `控制台 / <b>${h(TITLES[routeBase] || route)}</b>`;
  if (!sameRoute) $('view').innerHTML = '<div class="empty">加载中…</div>';
  try { await pageFn(); } catch (e) { $('view').innerHTML = `<div class="note" style="border-left-color:var(--bad)"><b>加载失败：</b>${h(e.message)}</div>`; }
  $('view').scrollTop = keepTop;
}
// 四个监控页共用的 HAMi 快照（带短时缓存，切换页不重复请求）
async function hamiSnapshot(force) {
  if (!force && S.cache.monitor && Date.now() - S.cache.monitor.t < 15000) return S.cache.monitor.d;
  const d = await api('GET', '/cp/monitor/snapshot');
  S.cache.monitor = { d, t: Date.now() };
  return d;
}
function monitorActions(d) {
  const live = d && d.source === 'hami-live';
  const label = (d && d.sourceLabel) || 'HAMi 对账';
  return `<span class="mon-src"><span class="live" style="${live ? '' : 'background:#f59e0b'}"></span>数据源 ${h(label)}（无需 hami-webui）</span><button class="btn btn-sm" onclick="refreshMonitor()">刷新</button>`;
}
async function refreshMonitor() {
  S.cache.monitor = null;
  await render();
  toast('已刷新 HAMi 实时数据');
}
window.addEventListener('hashchange', render);
window.addEventListener('DOMContentLoaded', async () => {
  const as = new URLSearchParams(location.search).get('as');
  if (as === 'admin') { S.role = 'admin'; S.user = 'admin'; }
  else if (as && ['zhangwei', 'lina', 'wangqiang'].includes(as)) { S.role = 'user'; S.user = as; }
  const sel = $('roleSel');
  if (sel) sel.value = S.role === 'admin' ? 'admin' : S.user;
  try { S.me = await api('GET', '/cp/me'); } catch (e) { /* ignore */ }
  render();
});

// ---------------- 用户工作台 ----------------
async function pageHome() {
  const [sum, tasks, apps] = await Promise.all([api('GET', '/cp/usage/summary'), api('GET', '/cp/tasks'), api('GET', '/cp/apps')]);
  const running = tasks.filter((t) => ['ACTIVE', 'PROVISIONING', 'QUOTA_LOCKED'].includes(t.state)).length;
  const queued = tasks.filter((t) => t.state === 'PENDING').length;
  const tot = sum.totals || {};
  const myQuotaRows = apps.flatMap((a) => a.quotas.map((q) => ({ app: a.name, ...q })));
  $('view').innerHTML = pageHead('工作台首页', '任务驱动：选择应用与任务类型提交，算力自动申请与释放。', `<button class="btn btn-primary" onclick="go('newtask')">＋ 新建任务</button>`) + `
    <div class="grid g4 mb18">
      <div class="stat"><div class="label">我的应用</div><div class="num">${apps.length}<small>个</small></div><div class="desc">生效配额 ${apps.reduce((s, a) => s + a.quotas.filter((q) => q.state === 'active').length, 0)} 项</div></div>
      <div class="stat"><div class="label">进行中任务</div><div class="num">${running}<small>个</small></div><div class="desc">排队中 ${queued} 个</div></div>
      <div class="stat"><div class="label">累计 Token 用量</div><div class="num">${num(tot.total_tokens)}</div><div class="desc">输入 ${num(tot.prompt_tokens)} · 输出 ${num(tot.completion_tokens)}</div></div>
      <div class="stat"><div class="label">累计卡时</div><div class="num">${(Number(tot.gpu_seconds || 0) / 3600).toFixed(1)}<small>小时</small></div><div class="desc">调用 ${num(tot.calls)} 次 · 仅统计用量</div></div>
    </div>
    <div class="grid g2">
      <div class="card"><div class="card-h"><h3>我的应用配额</h3><span class="sub">上限内按需取用，非独占</span></div><div class="card-b table-wrap"><table>
        <thead><tr><th>应用</th><th>卡型</th><th>上限</th><th>已用</th><th>状态</th></tr></thead><tbody>
        ${myQuotaRows.length ? myQuotaRows.map((q) => `<tr><td>${h(q.app)}</td><td>${h(q.gpu_type)}</td><td>${q.limit_total}</td><td>${q.used}</td><td>${badge(...(QSTATE[q.state] || [q.state, 'b-muted']))}</td></tr>`).join('') : emptyRow(5, '暂无配额，请先到「算力申请」提交')}
        </tbody></table></div></div>
      <div class="card"><div class="card-h"><h3>近期任务</h3><span class="sub">最近 8 条</span></div><div class="card-b table-wrap"><table>
        <thead><tr><th>任务</th><th>应用</th><th>类型</th><th>状态</th><th>提交</th></tr></thead><tbody>
        ${tasks.slice(0, 8).map((t) => `<tr><td class="mono">#${t.id}</td><td>${h(t.app_name)}</td><td>${TASK_LABEL[t.task_type] || t.task_type}</td><td>${badge(...(TASK_STATE[t.state] || [t.state, 'b-muted']))}</td><td>${fmt(t.created_at)}</td></tr>`).join('') || emptyRow(5)}
        </tbody></table></div></div>
    </div>`;
}

async function pageNewTask() {
  const [appsAll, routes] = await Promise.all([api('GET', '/cp/apps'), api('GET', '/cp/routes')]);
  const apps = appsAll.filter((a) => a.state === 'active');
  const disabledCount = appsAll.length - apps.length;
  S.cache.newApps = apps; S.cache.newRoutes = routes.rules.filter((r) => r.enabled);
  $('view').innerHTML = pageHead('新建任务', '任务从所选应用配额取用算力；不填写卡型、卡数，由平台策略模板决定。') + `
    <div class="note"><b>调度说明</b>　提交后按「应用上限 + 物理余量」双重校验：均满足直接锁定并运行；应用上限不足进入应用内 FIFO 队列，物理余量不足进入全局 FIFO 队列。任务结束自动归还配额并结算用量。${disabledCount ? `<br><b>应用范围</b>　已停用的 ${disabledCount} 个应用不可新建任务，不在下方列表展示。` : ''}</div>
    <div class="card" style="max-width:760px"><div class="card-h"><h3>任务参数</h3><span class="sub">普通用户视图</span></div><div class="card-b">
      <div class="row2">
        <div class="field"><label>所属应用</label><select id="tApp" onchange="syncTaskForm()" ${apps.length ? '' : 'disabled'}>${apps.length ? apps.map((a) => `<option value="${a.id}" data-type="${a.type}" data-sec="${a.sec_level}">${h(a.name)}（${TYPE_LABEL[a.type] || a.type} · ${a.sec_level}）</option>`).join('') : '<option value="">暂无启用中的应用</option>'}</select><span class="hint" id="tQuotaHint"></span></div>
        <div class="field"><label>任务类型</label><select id="tType" onchange="syncTaskForm()"><option value="inference">模型推理</option><option value="kb_qa">知识库问答</option><option value="agent">Agent 执行</option><option value="training">模型微调</option></select></div>
      </div>
      <div class="field" id="tModelField"><label>逻辑模型名</label><select id="tModel"></select><span class="hint">仅展示当前应用密级可用的逻辑模型；平台按路由策略选择物理后端。</span></div>
      <div class="field"><label id="tPromptLabel">业务参数 / Prompt</label><textarea id="tPrompt" placeholder="输入 Prompt 或业务说明…"></textarea></div>
      <button class="btn btn-primary" onclick="submitTask()" ${apps.length ? '' : 'disabled'}>提交任务</button>
    </div></div>`;
  syncTaskForm();
}
function syncTaskForm() {
  const sel = $('tApp'); if (!sel) return;
  const opt = sel.selectedOptions[0]; const app = S.cache.newApps.find((a) => String(a.id) === sel.value);
  const tt = $('tType').value;
  if (!opt || !app) {
    $('tModel').innerHTML = '<option value="">无可用模型</option>';
    $('tQuotaHint').textContent = '暂无启用中的应用，请先在「应用管理」启用应用';
    return;
  }
  const sec = opt.dataset.sec;
  const clr = sec === '秘密' ? 2 : 1;
  const rules = S.cache.newRoutes.filter((r) => r.max_clearance >= clr);
  $('tModel').innerHTML = rules.map((r) => `<option value="${r.logical_model}">${r.logical_model}</option>`).join('') || '<option value="">无可用模型</option>';
  $('tModelField').style.display = tt === 'training' ? 'none' : 'flex';
  $('tPromptLabel').textContent = tt === 'training' ? '数据集与训练参数' : '业务参数 / Prompt';
  const active = app.quotas.filter((q) => q.state === 'active');
  $('tQuotaHint').textContent = active.length ? '生效配额：' + active.map((q) => `${q.gpu_type} ${q.limit_total - q.used}/${q.limit_total}`).join('，') : '该应用暂无生效配额，提交前请先申请';
}
async function submitTask() {
  if (!$('tApp') || !$('tApp').value) { toast('暂无启用中的应用，无法新建任务'); return; }
  if (!S.cache.newApps.some((a) => String(a.id) === $('tApp').value && a.state === 'active')) { toast('所选应用已停用，不能新建任务'); return; }
  const app_id = Number($('tApp').value), task_type = $('tType').value;
  const body = { app_id, task_type, prompt: $('tPrompt').value.trim() };
  if (task_type !== 'training') body.logical_model = $('tModel').value;
  try {
    const t = await api('POST', '/cp/tasks', body);
    toast(t.state === 'PENDING' ? `任务 #${t.id} 已进入队列等待` : `任务 #${t.id} 已提交并锁定配额`);
    go('tasks');
  } catch (e) { toast(e.message); }
}

async function pageTasks() {
  const tasks = await api('GET', '/cp/tasks');
  S.cache.tasks = tasks;
  $('view').innerHTML = pageHead('我的任务', '实时展示任务状态与资源占用。', `<button class="btn btn-primary" onclick="go('newtask')">＋ 新建任务</button>`) + `
    <div class="card"><div class="card-b table-wrap"><table>
      <thead><tr><th>任务</th><th>应用</th><th>类型</th><th>逻辑模型</th><th>卡型</th><th>状态</th><th>提交时间</th><th>操作</th></tr></thead><tbody>
      ${tasks.map((t) => {
        const st = TASK_STATE[t.state] || [t.state, 'b-muted'];
        const q = t.queue && t.queue.status === 'WAITING' ? `<div class="desc">${t.queue.queue_scope === 'app' ? '应用内队列' : '全局队列'}</div>` : '';
        const canCancel = ['SUBMITTED', 'PENDING', 'QUOTA_LOCKED', 'PROVISIONING', 'ACTIVE'].includes(t.state);
        return `<tr><td class="mono">#${t.id}</td><td>${h(t.app_name)}</td><td>${TASK_LABEL[t.task_type] || t.task_type}</td><td class="mono">${h(t.logical_model || '—')}</td><td>${h(t.gpu_type || '—')}</td><td>${badge(...st)}${q}</td><td>${fmt(t.created_at)}</td><td><button class="btn btn-sm" onclick="viewTask(${t.id})">详情</button> ${canCancel ? `<button class="btn btn-sm btn-danger" onclick="cancelTask(${t.id})">取消</button>` : ''}</td></tr>`;
      }).join('') || emptyRow(8, '还没有任务，点击右上角「新建任务」')}
      </tbody></table></div></div>`;
}
async function viewTask(id) {
  const t = await api('GET', `/cp/tasks/${id}`);
  const alloc = t.allocation;
  modal(`任务 #${t.id}`, `
    <div class="kv"><span class="k">应用</span><span class="v">${h(t.app_name)}</span></div>
    <div class="kv"><span class="k">任务类型</span><span class="v">${TASK_LABEL[t.task_type] || t.task_type}</span></div>
    <div class="kv"><span class="k">状态</span><span class="v">${badge(...(TASK_STATE[t.state] || [t.state, 'b-muted']))}</span></div>
    <div class="kv"><span class="k">逻辑模型 / 卡型 / 卡数</span><span class="v">${h(t.logical_model || '—')} / ${h(t.gpu_type)} / ${t.required_gpu}</span></div>
    <div class="kv"><span class="k">提交 / 开始 / 结束</span><span class="v">${fmt(t.created_at)} / ${fmt(t.started_at)} / ${fmt(t.finished_at)}</span></div>
    ${t.error ? `<div class="kv"><span class="k">说明</span><span class="v">${h(t.error)}</span></div>` : ''}
    <div class="field mt12"><label>业务参数</label><div class="code">${h(t.prompt || '（空）')}</div></div>
    ${alloc ? `<div class="field"><label>资源下发（allocation）</label><div class="code">${h(JSON.stringify({ pod: alloc.pod_name, namespace: alloc.namespace, state: alloc.state, request: alloc.resource_request }, null, 2))}</div></div>` : ''}`);
}
async function cancelTask(id) {
  try { await api('POST', `/cp/tasks/${id}/cancel`); toast('任务已取消，配额已归还'); render(); } catch (e) { toast(e.message); }
}

async function pageQuota() {
  const apps = await api('GET', '/cp/apps');
  const details = await Promise.all(apps.map((a) => api('GET', `/cp/apps/${a.id}/quota`)));
  const requests = details.flatMap((d) => d.requests).sort((a, b) => b.id - a.id);
  const quotas = details.flatMap((d) => d.quotas);
  S.cache.quotaApps = apps;
  $('view').innerHTML = pageHead('算力申请', '按「主体 / 分区 / 额度 / 周期」四维申请应用配额；管理员审批后生效。', `<button class="btn btn-primary" onclick="openQuotaReqModal()">＋ 新建申请</button>`) + `
    <div class="note"><b>申请范围</b>　① 申请主体＝业务应用（负责人提交、管理员审批）；② 资源分区＝卡型（秘密级应用仅可选国产卡型）；③ 额度＝软配额上限（按需取用，非独占）并填写近 14 天 P95 峰值依据，知识库可另报常驻保障；④ 周期＝有效期。
      <br><b>授信上限</b>　平台当前授信系数 <b>1.3</b>、已预留系统冗余（由管理员在管理后台配置，本页只读）。<b>分类回收</b>　知识库保留常驻保障；Agent 冻结后排空在途；推理/微调标准回收（冻结 → 排空 → 回收，在途不中断）。<br><b>停用规则</b>　已停用的应用不可申请算力或新建任务；停用时待审批的算力申请自动关闭，审批时也会拦截。</div>
    <div class="card"><div class="card-h"><h3>我的应用配额</h3><span class="sub">上限 / 常驻保障 / 占用 / 可用 / 有效期</span></div><div class="card-b table-wrap"><table>
      <thead><tr><th>应用</th><th>类型</th><th>卡型</th><th>上限</th><th>常驻保障</th><th>占用</th><th>可用</th><th>有效期至</th><th>状态</th></tr></thead><tbody>
      ${quotas.map((q) => `<tr><td>${h(q.app_name)}</td><td>${TYPE_LABEL[q.app_type] || q.app_type}</td><td>${h(q.gpu_type)}</td><td>${q.limit_total}</td><td>${q.reserved}</td><td>${q.used}</td><td>${q.available}</td><td>${q.valid_until || '—'}</td><td>${badge(...(QSTATE[q.state] || [q.state, 'b-muted']))}</td></tr>`).join('') || emptyRow(9, '暂无配额，点击右上角新建申请')}
      </tbody></table></div></div>
    <div class="card"><div class="card-h"><h3>申请记录</h3><span class="sub">待审批 / 已通过 / 已驳回 / 已过期 / 已收回</span></div><div class="card-b table-wrap"><table>
      <thead><tr><th>编号</th><th>应用</th><th>卡型</th><th>申请上限</th><th>峰值依据</th><th>有效期</th><th>状态</th><th>审批意见</th><th>提交时间</th></tr></thead><tbody>
      ${requests.map((r) => `<tr><td class="mono">#${r.id}</td><td>${h((apps.find((a) => a.id === r.app_id) || {}).name || r.app_id)}</td><td>${h(r.gpu_type)}</td><td>${r.limit_total}</td><td>${r.peak_basis}</td><td>${r.valid_months} 个月</td><td>${badge(...(RSTATE[r.state] || [r.state, 'b-muted']))}</td><td>${h(r.review_comment || '—')}</td><td>${fmt(r.created_at)}</td></tr>`).join('') || emptyRow(9, '暂无申请记录')}
      </tbody></table></div></div>`;
}
function openQuotaReqModal() {
  const apps = (S.cache.quotaApps || []).filter((a) => a.state === 'active');
  if (!apps.length) { toast('暂无启用中的应用，无法申请算力'); return; }
  modal('新建算力申请', `
    <div class="row2">
      <div class="field"><label>申请主体（业务应用）</label><select id="qApp" onchange="syncQuotaApp()">${apps.map((a) => `<option value="${a.id}" data-sec="${a.sec_level}" data-type="${a.type}">${h(a.name)}（${a.sec_level}）</option>`).join('')}</select><span class="hint">仅启用中的应用可申请算力，已停用应用不在此列表</span></div>
      <div class="field"><label>资源分区（卡型）</label><select id="qType"><option value="A100">A100（NVIDIA）</option><option value="K100_AI">K100_AI（海光）</option><option value="Ascend910B">Ascend910B（昇腾）</option><option value="MLU370">MLU370（寒武纪）</option></select></div>
    </div>
    <div class="row3">
      <div class="field"><label>申请上限（卡）</label><input id="qLimit" type="number" min="1" value="2"></div>
      <div class="field"><label>常驻保障（仅知识库）</label><input id="qReserved" type="number" min="0" value="0"><span class="hint" id="qResHint"></span></div>
      <div class="field"><label>有效期（月）</label><input id="qMonths" type="number" min="1" value="6"></div>
    </div>
    <div class="field"><label>峰值依据（近 14 天 P95 峰值，卡）</label><input id="qPeak" type="number" min="0" value="1"><span class="hint">审批据此核定上限合理性</span></div>
    <div class="field"><label>用途说明</label><textarea id="qPurpose" placeholder="例如：知识库常驻检索 + 高峰弹性生成"></textarea></div>`,
    `<button class="btn" onclick="closeModal()">取消</button><button class="btn btn-primary" onclick="submitQuotaReq()">提交申请</button>`);
  syncQuotaApp();
}
function syncQuotaApp() {
  const opt = $('qApp').selectedOptions[0]; const sec = opt.dataset.sec; const type = opt.dataset.type;
  Array.from($('qType').options).forEach((o) => { o.disabled = sec === '秘密' && !['K100_AI', 'Ascend910B', 'MLU370'].includes(o.value); });
  if ($('qType').selectedOptions[0].disabled) $('qType').value = 'K100_AI';
  $('qReserved').disabled = type !== 'knowledge_base';
  if (type !== 'knowledge_base') $('qReserved').value = 0;
  $('qResHint').textContent = type === 'knowledge_base' ? '不可回收最小实例，按 14 天 P95 + 缓冲核定' : '仅知识库应用可申报';
}
async function submitQuotaReq() {
  try {
    await api('POST', `/cp/apps/${$('qApp').value}/quota-requests`, {
      gpu_type: $('qType').value, limit_total: Number($('qLimit').value), reserved: Number($('qReserved').value),
      peak_basis: Number($('qPeak').value), valid_months: Number($('qMonths').value), purpose: $('qPurpose').value.trim(),
    });
    closeModal(); toast('申请已提交，等待管理员审批'); render();
  } catch (e) { toast(e.message); }
}

async function pageUsage() {
  const [sum, rows] = await Promise.all([api('GET', '/cp/usage/summary'), api('GET', '/cp/usage?limit=80')]);
  const tot = sum.totals || {};
  const maxDay = Math.max(1, ...sum.by_day.map((d) => d.tokens + d.gpu_seconds));
  $('view').innerHTML = pageHead('我的用量', '只统计 token、卡时与调用次数，不计价、不涉及价格、不做成本估算。') + `
    <div class="grid g4 mb18">
      <div class="stat"><div class="label">总 Token</div><div class="num">${num(tot.total_tokens)}</div><div class="desc">输入 ${num(tot.prompt_tokens)} · 输出 ${num(tot.completion_tokens)}</div></div>
      <div class="stat"><div class="label">卡时</div><div class="num">${(Number(tot.gpu_seconds || 0) / 3600).toFixed(2)}<small>小时</small></div><div class="desc">${num(tot.gpu_seconds)} 卡秒</div></div>
      <div class="stat"><div class="label">调用 / 执行次数</div><div class="num">${num(tot.calls)}</div><div class="desc">含任务执行与网关调用</div></div>
      <div class="stat"><div class="label">统计口径</div><div class="num" style="font-size:15px;margin-top:8px">纯用量统计</div><div class="desc">token 来自网关，卡时按分配起止</div></div>
    </div>
    <div class="grid g2 mb18">
      <div class="card"><div class="card-h"><h3>按应用汇总</h3><span class="sub">app 维度</span></div><div class="card-b table-wrap"><table>
        <thead><tr><th>应用</th><th>类型</th><th>Token</th><th>卡时(s)</th><th>次数</th></tr></thead><tbody>
        ${sum.by_app.map((r) => `<tr><td>${h(r.app_name || '—')}</td><td>${TYPE_LABEL[r.app_type] || '—'}</td><td>${num(r.tokens)}</td><td>${num(r.gpu_seconds)}</td><td>${num(r.calls)}</td></tr>`).join('') || emptyRow(5)}
        </tbody></table></div></div>
      <div class="card"><div class="card-h"><h3>按任务类型</h3><span class="sub">token 与卡时</span></div><div class="card-b table-wrap"><table>
        <thead><tr><th>任务类型</th><th>Token</th><th>卡时(s)</th><th>次数</th></tr></thead><tbody>
        ${sum.by_task_type.map((r) => `<tr><td>${TASK_LABEL[r.task_type] || r.task_type}</td><td>${num(r.tokens)}</td><td>${num(r.gpu_seconds)}</td><td>${num(r.calls)}</td></tr>`).join('') || emptyRow(4)}
        </tbody></table></div></div>
    </div>
    <div class="card"><div class="card-h"><h3>近 7 日趋势</h3><span class="sub">相对用量（token + 卡秒）</span></div><div class="card-b">
      ${sum.by_day.map((d) => `<div style="display:flex;align-items:center;gap:10px;margin-bottom:7px"><span class="mono" style="width:46px">${h(d.day)}</span><div class="bar" style="flex:1;margin:0;height:9px"><i style="width:${Math.max(3, (d.tokens + d.gpu_seconds) / maxDay * 100)}%"></i></div><span class="small muted" style="width:150px;text-align:right">${num(d.tokens)} tok · ${num(d.gpu_seconds)} 卡秒</span></div>`).join('') || '<div class="empty">暂无数据</div>'}
    </div></div>
    <div class="card"><div class="card-h"><h3>用量明细</h3><span class="sub">单次任务 / 调用</span></div><div class="card-b table-wrap"><table>
      <thead><tr><th>时间</th><th>应用</th><th>任务</th><th>类型</th><th>逻辑模型 → 物理模型</th><th>输入</th><th>输出</th><th>合计</th><th>卡时(s)</th></tr></thead><tbody>
      ${rows.map((r) => `<tr><td>${fmt(r.finished_at)}</td><td>${h(r.app_name || '—')}</td><td class="mono">${r.task_id ? '#' + r.task_id : '网关调用'}</td><td>${TASK_LABEL[r.task_type] || r.task_type || '—'}</td><td class="mono">${h(r.logical_model || '—')}${r.routed_model ? ' → ' + h(r.routed_model) : ''}</td><td>${num(r.prompt_tokens)}</td><td>${num(r.completion_tokens)}</td><td><b>${num(r.total_tokens)}</b></td><td>${num(r.gpu_seconds)}</td></tr>`).join('') || emptyRow(9)}
      </tbody></table></div></div>`;
}

async function pageKb() {
  const kbs = await api('GET', '/cp/knowledge-bases');
  S.cache.kbs = kbs;
  $('view').innerHTML = pageHead('知识库', '上传文档并标注密级，检索按令牌密级过滤。') + `
    <div class="grid g2">${kbs.map((k) => `<div class="card"><div class="card-h"><h3>${h(k.name)}</h3>${badge(k.sec_level === '秘密' ? '秘密' : '内部', k.sec_level === '秘密' ? 'b-bad' : 'b-info')}</div><div class="card-b">
      <div class="grid g3 mb12"><div class="stat"><div class="label">文档</div><div class="num">${k.docs_count}</div></div><div class="stat"><div class="label">分块</div><div class="num">${num(k.chunks_count)}</div></div><div class="stat"><div class="label">索引状态</div><div class="num" style="font-size:15px;margin-top:8px">${k.status === 'ready' ? '就绪' : '重建中'}</div></div></div>
      <div class="desc mb12">负责人：${h(k.owner_name)} · 更新于 ${fmt(k.updated_at)}</div>
      <button class="btn btn-sm btn-primary" onclick="openUploadDoc(${k.id})">＋ 上传文档</button>
      <button class="btn btn-sm" onclick="reindexKb(${k.id})">重建索引</button>
    </div></div>`).join('') || '<div class="empty">暂无知识库</div>'}</div>`;
}
function openUploadDoc(kbId) {
  modal('上传文档', `<div class="field"><label>文档名称</label><input id="docName" placeholder="例如：装配工艺规范-2026.pdf"></div>
    <div class="field"><label>密级标注</label><select id="docSec"><option value="内部">内部</option><option value="秘密">秘密</option></select></div>`,
    `<button class="btn" onclick="closeModal()">取消</button><button class="btn btn-primary" onclick="submitDoc(${kbId})">上传</button>`);
}
async function submitDoc(kbId) {
  try { await api('POST', `/cp/knowledge-bases/${kbId}/documents`, { name: $('docName').value.trim(), sec_level: $('docSec').value }); closeModal(); toast('文档已上传并完成分块索引（本地演示）'); render(); } catch (e) { toast(e.message); }
}
async function reindexKb(kbId) {
  try { const r = await api('POST', `/cp/knowledge-bases/${kbId}/reindex`); toast(r.message || '索引重建完成'); render(); } catch (e) { toast(e.message); }
}

async function pageAgent() {
  const agents = await api('GET', '/cp/agents');
  $('view').innerHTML = pageHead('我的 Agent', '采用 Deep Agents SDK 底座：仅配置 prompt、工具清单与绑定逻辑模型名，平台负责鉴权、密级与审计。') + `
    <div class="grid g2">${agents.map((a) => `<div class="card"><div class="card-h"><h3>${h(a.name)}</h3><span class="sub">绑定逻辑模型：${h(a.logical_model)}</span></div><div class="card-b">
      <div class="field"><label>System Prompt</label><div class="code">${h(a.prompt)}</div></div>
      <div class="field"><label>工具清单</label><div class="pill-list">${(a.tools || []).map((t) => `<span class="badge b-info">${h(t.name)} · ${h(t.desc || '')}</span>`).join('') || '<span class="muted small">无工具</span>'}</div></div>
      <button class="btn btn-sm btn-primary" onclick="openAgentEdit(${a.id})">编辑配置</button>
    </div></div>`).join('') || '<div class="empty">暂无 Agent</div>'}</div>`;
  S.cache.agents = agents;
}
function openAgentEdit(id) {
  const a = S.cache.agents.find((x) => x.id === id);
  modal('编辑 Agent 配置', `<div class="field"><label>System Prompt</label><textarea id="agPrompt" style="min-height:110px">${h(a.prompt)}</textarea></div>
    <div class="field"><label>工具清单（JSON 数组）</label><textarea id="agTools" class="mono">${h(JSON.stringify(a.tools || [], null, 2))}</textarea></div>
    <div class="field"><label>绑定逻辑模型名</label><input id="agModel" value="${h(a.logical_model)}"></div>`,
    `<button class="btn" onclick="closeModal()">取消</button><button class="btn btn-primary" onclick="saveAgent(${id})">保存</button>`);
}
async function saveAgent(id) {
  try {
    const tools = JSON.parse($('agTools').value || '[]');
    await api('PUT', `/cp/agents/${id}`, { prompt: $('agPrompt').value, tools, logical_model: $('agModel').value.trim() });
    closeModal(); toast('Agent 配置已保存'); render();
  } catch (e) { toast(e.message === 'Unexpected end of JSON input' ? '工具清单不是合法 JSON' : e.message); }
}

// ---------------- 管理后台 ----------------
async function pageModels() {
  const models = await api('GET', '/cp/models');
  S.cache.models = models;
  $('view').innerHTML = pageHead('模型管理', '模型仓库：版本、格式、参数规模、来源、密级与部署状态；部署后接入模型路由。', `<button class="btn btn-primary" onclick="openModelCreate()">＋ 注册模型</button>`) + `
    <div class="card"><div class="card-b table-wrap"><table>
      <thead><tr><th>ID</th><th>模型</th><th>版本</th><th>格式/规模</th><th>来源</th><th>密级</th><th>逻辑模型名</th><th>框架</th><th>状态</th><th>操作</th></tr></thead><tbody>
      ${models.map((m) => `<tr><td class="mono">#${m.id}</td><td><b>${h(m.name)}</b></td><td>${h(m.version)}</td><td>${h(m.format)} / ${h(m.params)}</td><td>${h(m.source)}</td><td>${badge(m.sec_level, m.sec_level === '秘密' ? 'b-bad' : 'b-info')}</td><td class="mono">${h(m.logical_model)}</td><td>${h(m.runtime)}</td><td>${modelStatusBadge(m.status)}</td><td>
        ${m.status === 'registered' || m.status === 'stopped' ? `<button class="btn btn-sm btn-primary" onclick="deployModel(${m.id})">部署</button>` : ''}
        ${m.status === 'running' || m.status === 'deploying' ? `<button class="btn btn-sm btn-danger" onclick="stopModel(${m.id})">停止</button>` : ''}
      </td></tr>`).join('') || emptyRow(10)}
      </tbody></table></div></div>`;
}
function modelStatusBadge(s) {
  return { registered: ['已登记', 'b-muted'], deploying: ['部署中', 'b-warn'], running: ['运行中', 'b-ok'], stopped: ['已停止', 'b-muted'], error: ['异常', 'b-bad'] }[s] ? badge(...({ registered: ['已登记', 'b-muted'], deploying: ['部署中', 'b-warn'], running: ['运行中', 'b-ok'], stopped: ['已停止', 'b-muted'], error: ['异常', 'b-bad'] }[s])) : badge(s);
}
function openModelCreate() {
  modal('注册模型', `<div class="row2">
      <div class="field"><label>模型名称</label><input id="mName" placeholder="Qwen2.5-14B-Instruct"></div>
      <div class="field"><label>版本</label><input id="mVersion" value="v1.0"></div>
    </div><div class="row3">
      <div class="field"><label>格式</label><select id="mFormat"><option>safetensors</option><option>gguf</option><option>onnx</option></select></div>
      <div class="field"><label>参数规模</label><input id="mParams" value="7B"></div>
      <div class="field"><label>来源</label><select id="mSource"><option value="preset">预置模型</option><option value="upload">本地上传</option><option value="repository">内网模型仓库</option></select></div>
    </div><div class="row3">
      <div class="field"><label>密级</label><select id="mSec"><option>内部</option><option>秘密</option></select></div>
      <div class="field"><label>逻辑模型名</label><input id="mLogical" placeholder="general-chat"></div>
      <div class="field"><label>推理框架</label><select id="mRuntime"><option>vLLM</option><option>MindIE</option></select></div>
    </div><div class="note mb0">注册后进入仓库，状态为「已登记」；在「模型部署」或列表操作中提交部署，成功后自动注册 backend 并追加到对应逻辑模型的候选后端。</div>`,
    `<button class="btn" onclick="closeModal()">取消</button><button class="btn btn-primary" onclick="createModel()">注册</button>`);
}
async function createModel() {
  try {
    await api('POST', '/cp/models', { name: $('mName').value.trim(), version: $('mVersion').value.trim(), format: $('mFormat').value, params: $('mParams').value.trim(), source: $('mSource').value, sec_level: $('mSec').value, logical_model: $('mLogical').value.trim(), runtime: $('mRuntime').value });
    closeModal(); toast('模型已登记入库'); render();
  } catch (e) { toast(e.message); }
}
async function deployModel(id) { try { await api('POST', `/cp/models/${id}/deploy`, {}); toast('部署已提交，约 2 秒后完成并接入路由'); setTimeout(render, 2400); render(); } catch (e) { toast(e.message); } }
async function stopModel(id) { try { await api('POST', `/cp/models/${id}/stop`); toast('模型已停止，对应 backend 已下线'); render(); } catch (e) { toast(e.message); } }

async function pageDeploy() {
  const models = await api('GET', '/cp/models');
  const candidates = models.filter((m) => ['registered', 'stopped'].includes(m.status));
  $('view').innerHTML = pageHead('模型部署', '按模型规模自动匹配算力，资源不足进入部署队列。') + `
    <div class="card" style="max-width:820px"><div class="card-h"><h3>提交部署</h3><span class="sub">部署完成后自动注册 backend 并接入路由</span></div><div class="card-b">
      <div class="row2">
        <div class="field"><label>选择模型</label><select id="dModel">${candidates.map((m) => `<option value="${m.id}" data-logical="${h(m.logical_model)}" data-runtime="${h(m.runtime)}" data-sec="${h(m.sec_level)}">${h(m.name)} ${h(m.version)}（${h(m.status)}）</option>`).join('') || '<option value="">暂无可部署模型，请先在模型管理注册</option>'}</select></div>
        <div class="field"><label>逻辑模型名</label><input id="dLogical" placeholder="general-chat"></div>
      </div>
      <div class="row2">
        <div class="field"><label>推理框架</label><select id="dRuntime"><option>vLLM</option><option>MindIE</option></select></div>
        <div class="field"><label>密级</label><select id="dSec"><option>内部</option><option>秘密</option></select></div>
      </div>
      <button class="btn btn-primary" onclick="submitDeploy()">提交部署</button>
    </div></div>
    <div class="card"><div class="card-h"><h3>部署状态</h3><span class="sub">运行中 / 部署中 / 已停止</span></div><div class="card-b table-wrap"><table>
      <thead><tr><th>模型</th><th>逻辑模型名</th><th>框架</th><th>密级</th><th>状态</th><th>物理后端</th><th>操作</th></tr></thead><tbody>
      ${models.map((m) => `<tr><td>${h(m.name)} ${h(m.version)}</td><td class="mono">${h(m.logical_model)}</td><td>${h(m.runtime)}</td><td>${h(m.sec_level)}</td><td>${modelStatusBadge(m.status)}</td><td class="mono">${h(m.backend_id || '—')}</td><td>${m.status === 'running' || m.status === 'deploying' ? `<button class="btn btn-sm btn-danger" onclick="stopModel(${m.id})">停止</button>` : `<button class="btn btn-sm" onclick="deployModel(${m.id})">部署</button>`}</td></tr>`).join('') || emptyRow(7)}
      </tbody></table></div></div>`;
  const dm = $('dModel'); if (dm && dm.value) syncDeployForm();
  if (dm) dm.onchange = syncDeployForm;
}
function syncDeployForm() {
  const o = $('dModel').selectedOptions[0]; if (!o) return;
  $('dLogical').value = o.dataset.logical || ''; $('dRuntime').value = o.dataset.runtime || 'vLLM'; $('dSec').value = o.dataset.sec || '内部';
}
async function submitDeploy() {
  const id = $('dModel').value; if (!id) { toast('请先注册模型'); return; }
  try { await api('POST', `/cp/models/${id}/deploy`, { logical_model: $('dLogical').value.trim(), runtime: $('dRuntime').value, sec_level: $('dSec').value }); toast('部署已提交，约 2 秒后完成并接入路由'); setTimeout(render, 2400); render(); } catch (e) { toast(e.message); }
}

async function pageApps() {
  const [apps, users] = await Promise.all([api('GET', '/cp/apps'), api('GET', '/cp/users')]);
  S.cache.apps = apps; S.cache.users = users;
  $('view').innerHTML = pageHead('业务应用', '算力配额、模型调用与用量计量的统一主体。', `<button class="btn btn-primary" onclick="openAppCreate()">＋ 新建业务应用</button>`) + `
    <div class="note"><b>API 集成流程</b>　业务系统提交接入申请（申请名称、密级、逻辑模型、来源 IP）→ 管理员在「审批管理」通过 → 平台自动创建业务应用并颁发 AppKey / AppSecret（Secret 仅首次明文展示，平台只存哈希）→ 业务系统用 <span class="mono">POST /v1/oauth/token</span>（client_credentials）换取 1 小时 access_token → 调用 <span class="mono">/v1/chat/completions</span>。调用产生的用量记入该应用。</div>
    <div class="card"><div class="card-b table-wrap"><table>
      <thead><tr><th>应用</th><th>负责人</th><th>密级</th><th>配额上限 / 已用</th><th>AppKey</th><th>API 接入</th><th>状态</th><th>操作</th></tr></thead><tbody>
      ${apps.map((a) => `<tr><td><b>${h(a.name)}</b><div class="desc">${TYPE_LABEL[a.type] || a.type} · #${a.id}</div></td><td>${h(a.owner_name)}</td><td>${badge(a.sec_level, a.sec_level === '秘密' ? 'b-bad' : 'b-info')}</td><td>${a.total_limit} / ${a.total_used}</td><td class="mono">${a.app_key ? h(a.app_key.slice(0, 8)) + '••••' : '—'}</td><td>${badge(a.credential_state === 'active' ? '已启用' : a.credential_state === 'disabled' ? '已停用' : '未接入', a.credential_state === 'active' ? 'b-ok' : 'b-muted')}</td><td>${badge(a.state === 'active' ? '生效' : a.state === 'disabled' ? '已停用' : '归档', a.state === 'active' ? 'b-ok' : 'b-muted')}</td>
        <td><button class="btn btn-sm" onclick="openCred(${a.id})">凭证</button> <button class="btn btn-sm" onclick="openAppEdit(${a.id})">编辑</button> ${a.state === 'active' ? `<button class="btn btn-sm btn-danger" onclick="disableApp(${a.id})">停用</button>` : ''}</td></tr>`).join('') || emptyRow(8)}
      </tbody></table></div></div>`;
}
function openAppCreate() {
  const users = S.cache.users || [];
  modal('新建业务应用', `<div class="row2">
      <div class="field"><label>业务系统名称</label><input id="aName" placeholder="例如：ERP 报表助手"></div>
      <div class="field"><label>应用类型</label><select id="aType"><option value="external_system">外部业务系统</option><option value="knowledge_base">知识库</option><option value="agent">Agent</option><option value="inference">模型推理</option><option value="training">模型微调</option></select></div>
    </div><div class="row2">
      <div class="field"><label>负责人</label><select id="aOwner">${users.map((u) => `<option value="${u.id}" data-dept="${u.dept_id}">${h(u.display_name)}（${h(u.dept_name)}）</option>`).join('')}</select></div>
      <div class="field"><label>应用密级</label><select id="aSec"><option>内部</option><option>秘密</option></select></div>
    </div>
    <div class="field"><label>允许的逻辑模型（逗号分隔）</label><input id="aScopes" placeholder="general-chat,embedding-general"></div>
    <div class="field"><label>来源 IP 白名单（CIDR，逗号分隔，空表示仅平台内网）</label><input id="aIp" placeholder="10.20.0.0/16"></div>`,
    `<button class="btn" onclick="closeModal()">取消</button><button class="btn btn-primary" onclick="createApp()">创建并生成凭证</button>`);
}
async function createApp() {
  try {
    const ownerSel = $('aOwner').selectedOptions[0];
    const res = await api('POST', '/cp/apps', { name: $('aName').value.trim(), type: $('aType').value, owner_id: Number($('aOwner').value), dept_id: Number(ownerSel.dataset.dept), sec_level: $('aSec').value, scopes: $('aScopes').value.trim(), ip_whitelist: $('aIp').value.trim() });
    showCredResult(res.app_name || $('aName').value.trim(), res.app_key, res.app_secret, '业务应用已创建。AppSecret 仅本次明文展示，请立即保存。');
  } catch (e) { toast(e.message); }
}
function showCredResult(name, appKey, secret, title) {
  modal('API 凭证 · ' + name, `
    <div class="note"><b>重要提醒</b>　${h(title)}平台只保存 AppSecret 的哈希，之后无法再次查看明文，仅可通过「重置密钥」获取新密钥。</div>
    <div class="field"><label>AppKey</label><div class="code">${h(appKey)}</div></div>
    <div class="field"><label>AppSecret（仅本次展示）</label><div class="code">${h(secret)}</div></div>
    <div class="field"><label>调用示例</label><div class="code">curl -X POST http://localhost:8080/v1/oauth/token \\
  -H "Content-Type: application/json" \\
  -d '{"grant_type":"client_credentials","client_id":"${h(appKey)}","client_secret":"${h(secret)}"}'

curl http://localhost:8080/v1/chat/completions \\
  -H "Authorization: Bearer &lt;access_token&gt;" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"general-chat","messages":[{"role":"user","content":"你好"}]}'</div></div>`,
    `<button class="btn btn-primary" onclick="closeModal();render()">我已保存</button>`, true);
}
function openCred(appId) {
  const a = S.cache.apps.find((x) => x.id === appId);
  modal('API 凭证 · ' + a.name, `
    <div class="kv"><span class="k">AppKey</span><span class="v mono" style="font-weight:600">${h(a.app_key || '—')}</span></div>
    <div class="kv"><span class="k">AppSecret</span><span class="v">${badge('只存哈希 · 仅创建/重置时展示一次', 'b-muted')}</span></div>
    <div class="kv"><span class="k">凭证状态</span><span class="v">${badge(a.credential_state === 'active' ? '已启用' : '已停用', a.credential_state === 'active' ? 'b-ok' : 'b-muted')}</span></div>
    <div class="field mt12"><label>允许的逻辑模型（逗号分隔）</label><input id="cScopes" value="${h(a.scopes || '')}"></div>
    <div class="field"><label>来源 IP 白名单（CIDR，逗号分隔，空表示仅平台内网）</label><input id="cIp" value="${h(a.ip_whitelist || '')}"></div>
    <div class="field"><label>鉴权与调用方式</label><div class="code">POST /v1/oauth/token  { grant_type: "client_credentials", client_id: AppKey, client_secret: AppSecret }
→ { access_token, token_type: "bearer", expires_in: 3600 }

GET /v1/models
POST /v1/chat/completions   (Authorization: Bearer &lt;access_token&gt;)
POST /v1/embeddings</div></div>
    <div class="field"><label>安全规则</label><div class="desc">不改动明文存储密钥；重置后旧密钥立即失效；停用应用、配额冻结或密级低于模型最低密级时网关拒绝请求；全部变更写审计日志。</div></div>`,
    `<button class="btn" onclick="closeModal()">关闭</button><button class="btn btn-danger" onclick="disableApp(${appId})">停用应用</button><button class="btn" onclick="saveAppCred(${appId})">保存权限</button><button class="btn btn-primary" onclick="resetCred(${appId})">重置密钥</button>`, true);
}
async function saveAppCred(appId) {
  try { await api('PUT', `/cp/apps/${appId}`, { scopes: $('cScopes').value.trim(), ip_whitelist: $('cIp').value.trim() }); closeModal(); toast('模型权限与 IP 白名单已保存'); render(); } catch (e) { toast(e.message); }
}
async function resetCred(appId) {
  confirmAction({
    title: '重置应用凭证', confirmText: '确认重置', danger: true,
    desc: '重置该应用的 AppKey / AppSecret。',
    impacts: ['旧 AppSecret 立即失效，正在使用旧密钥的调用方需同步更新', '新密钥仅在本次展示，请妥善保存', '操作写入审计日志'],
    onConfirm: async () => {
      try {
        const res = await api('POST', `/cp/apps/${appId}/credentials/reset`);
        const a = S.cache.apps.find((x) => x.id === appId);
        showCredResult(a ? a.name : '#' + appId, res.app_key, res.app_secret, 'AppSecret 已重置，旧密钥立即失效。');
      } catch (e) { toast(e.message); }
    },
  });
}
function openAppEdit(appId) {
  const a = S.cache.apps.find((x) => x.id === appId);
  modal('编辑业务应用 · ' + a.name, `<div class="field"><label>应用名称</label><input id="eName" value="${h(a.name)}"></div>
    <div class="field"><label>允许的逻辑模型（逗号分隔）</label><input id="eScopes" value="${h(a.scopes || '')}"></div>
    <div class="field"><label>来源 IP 白名单</label><input id="eIp" value="${h(a.ip_whitelist || '')}"></div>`,
    `<button class="btn" onclick="closeModal()">取消</button><button class="btn btn-primary" onclick="saveAppEdit(${appId})">保存</button>`);
}
async function saveAppEdit(appId) {
  try { await api('PUT', `/cp/apps/${appId}`, { name: $('eName').value.trim(), scopes: $('eScopes').value.trim(), ip_whitelist: $('eIp').value.trim() }); closeModal(); toast('已保存'); render(); } catch (e) { toast(e.message); }
}
async function disableApp(appId) {
  confirmAction({
    title: '停用业务应用', confirmText: '确认停用', danger: true,
    desc: '停用后该应用将无法通过网关调用模型，也不能再申请算力或新建任务。',
    impacts: ['AppKey / AppSecret 立即失效', '排队中的任务被清理，不可再新建任务', '待审批的算力申请自动关闭，不可再申请算力', '生效配额进入排空回收，在途任务自然完成后归还', '操作写入审计日志'],
    onConfirm: async () => {
      try { await api('POST', `/cp/apps/${appId}/disable`); closeModal(); toast('应用已停用'); render(); } catch (e) { toast(e.message); }
    },
  });
}

async function pagePoolQuota() {
  const [qv, apps, nodes, devices] = await Promise.all([
    api('GET', '/cp/quotas'), api('GET', '/cp/apps'), api('GET', '/cp/resources/nodes'),
    api('GET', '/cp/resources/devices'),
  ]);
  S.cache.qv = qv;
  const appQuotas = apps.flatMap((a) => a.quotas.map((q) => ({ app: a.name, app_type: a.type, sec_level: a.sec_level, ...q })));
  const flt = S.opsFilter || '';
  const fNodes = flt ? nodes.filter((n) => n.gpu_type === flt) : nodes;
  // 物理卡运维排序：待处理/异常在前，健康其次，退役卡沉底
  const dvRank = { pending: 0, suspect: 1, isolated: 2, healthy: 3, maintenance: 4, offline: 5, retired: 6 };
  const sortedDevices = devices.slice().sort((a, b) => (dvRank[a.state] ?? 9) - (dvRank[b.state] ?? 9));
  const fDevices = flt ? sortedDevices.filter((d) => d.gpu_type === flt) : sortedDevices;
  const filterBar = flt ? `<div class="rel-bar"><span class="rel-txt">仅看卡型 <b>${h(flt)}</b> 的节点与设备</span><button class="btn btn-sm" onclick="clearOpsFilter()">✕ 清除</button></div>` : '';
  const nodeRows = fNodes.map((n) => `<tr><td title="${h(n.name)}"><b>${h(n.name)}</b></td><td>${h(n.gpu_type)}</td><td>${badge(...(NSTATE[n.state] || [n.state, 'b-muted']))}</td>
    <td>${Object.entries(n.device_states).map(([s, c]) => `${badge((DSTATE[s] || [s, 'b-muted'])[0], (DSTATE[s] || [s, 'b-muted'])[1])} ×${c}`).join(' ') || '<span class="muted">无设备</span>'}</td><td>${fmt(n.last_heartbeat)}</td>
    <td>${n.state === 'pending' ? `<button class="btn btn-sm btn-primary" onclick="nodeAction('${h(n.name)}','admit')">纳入资源池</button>` : ''}
        ${n.state === 'active' ? `<button class="btn btn-sm" onclick="nodeAction('${h(n.name)}','cordon')">停止分配</button>` : ''}
        ${['active', 'maintenance', 'offline', 'pending'].includes(n.state) ? `<button class="btn btn-sm btn-danger" onclick="nodeAction('${h(n.name)}','remove')">下架</button>` : ''}
        ${n.state === 'retired' ? `<button class="btn btn-sm btn-primary" onclick="nodeAction('${h(n.name)}','relist')">上架</button>` : ''}</td></tr>`).join('') || emptyRow(6);
  const pageSize = S.devPageSize || 10;
  const totalPages = Math.max(1, Math.ceil(fDevices.length / pageSize));
  const page = Math.min(Math.max(1, S.devPage || 1), totalPages);
  const pageDevices = fDevices.slice((page - 1) * pageSize, page * pageSize);
  const deviceRows = pageDevices.map((d) => `<tr><td title="${h(d.node_name)}">${h(d.node_name)}</td><td>${d.device_index}</td><td>${h(d.gpu_type)}</td><td class="mono" title="${h(d.uuid)}">${h(d.uuid)}</td><td>${badge(...(DSTATE[d.state] || [d.state, 'b-muted']))}</td><td title="${h(d.fault_code || '—')}">${h(d.fault_code || '—')}</td>
    <td>${d.state === 'pending' ? `<button class="btn btn-sm btn-primary" onclick="deviceAction(${d.id},'restore')">纳入</button>` : ''}
        ${['healthy', 'suspect'].includes(d.state) ? `<button class="btn btn-sm btn-danger" onclick="deviceAction(${d.id},'isolate')">隔离</button>` : ''}
        ${['isolated', 'maintenance', 'suspect', 'offline'].includes(d.state) ? `<button class="btn btn-sm" onclick="deviceAction(${d.id},'restore')">回池</button>` : ''}</td></tr>`).join('') || emptyRow(7);
  const devicePager = fDevices.length ? `<div class="pager"><span>共 ${fDevices.length} 张卡 · 第 ${page} / ${totalPages} 页</span><div class="pager-ctrl">
      <select onchange="setDevPageSize(this.value)" title="每页显示条数">${[10, 20, 50].map((n) => `<option value="${n}" ${n === pageSize ? 'selected' : ''}>${n} 条/页</option>`).join('')}</select>
      <button class="pager-btn" ${page <= 1 ? 'disabled' : ''} onclick="setDevPage(${page - 1})">‹ 上一页</button>
      <button class="pager-btn" ${page >= totalPages ? 'disabled' : ''} onclick="setDevPage(${page + 1})">下一页 ›</button>
    </div></div>` : '';
  $('view').innerHTML = pageHead('配额视图', '物理配额与应用配额两套账本。', `<button class="btn" onclick="syncReconcile()">⟳ 立即对账</button><button class="btn btn-primary" onclick="openOversellModal()">⚙ 授信超卖配置</button>`) + `
    <div class="card"><div class="card-h"><h3>物理配额视图</h3><span class="sub">总量 = 占用 + 锁定 + 可用</span></div><div class="card-b table-wrap"><table class="tbl-fixed">
      <colgroup><col style="width:13%"><col style="width:10%"><col style="width:8%"><col style="width:8%"><col style="width:8%"><col style="width:8%"><col style="width:18%"><col style="width:27%"></colgroup>
      <thead><tr><th>卡型</th><th>健康设备</th><th>总量</th><th>占用</th><th>锁定</th><th>可用</th><th>资源占用率</th><th>授信占用 / 可授信上限</th></tr></thead><tbody>
      ${qv.rows.map((r) => {
        const pct = r.total ? Math.round((r.used + r.locked) / r.total * 100) : 0;
        const cpct = Math.min(100, r.credit_percent || 0);
        return `<tr><td><span class="linkish" title="筛选该卡型的节点与设备" onclick="filterOps('${h(r.gpu_type)}')">${h(r.gpu_type)}</span></td><td>${r.healthy_devices}</td><td><b>${r.total}</b></td><td>${r.used}</td><td>${r.locked}</td><td>${r.available}</td>
          <td style="min-width:130px">${pct}%<div class="bar ${pct >= 90 ? 'bad' : pct >= 70 ? 'warn' : ''}"><i style="width:${pct}%"></i></div></td>
          <td style="min-width:170px">${r.credit_used} / ${r.credit_capacity} 卡（${r.credit_percent}%）<div class="bar ${cpct >= 95 ? 'bad' : cpct >= 80 ? 'warn' : ''}"><i style="width:${cpct}%"></i></div></td></tr>`;
      }).join('') || emptyRow(8)}
      </tbody></table></div></div>
    <div class="card"><div class="card-h"><h3>应用配额视图</h3><span class="sub">上限 / 常驻保障 / 占用 / 可用</span></div><div class="card-b table-wrap"><table class="tbl-fixed">
      <colgroup><col style="width:17%"><col style="width:9%"><col style="width:10%"><col style="width:7%"><col style="width:9%"><col style="width:7%"><col style="width:7%"><col style="width:12%"><col style="width:10%"><col style="width:12%"></colgroup>
      <thead><tr><th>应用</th><th>类型</th><th>卡型</th><th>上限</th><th>常驻保障</th><th>占用</th><th>可用</th><th>有效期至</th><th>状态</th><th>操作</th></tr></thead><tbody>
      ${appQuotas.map((q) => `<tr><td title="${h(q.app)}">${h(q.app)}</td><td>${TYPE_LABEL[q.app_type] || q.app_type}</td><td>${h(q.gpu_type)}</td><td>${q.limit_total}</td><td>${q.reserved}</td><td>${q.used}</td><td>${q.available}</td><td>${q.valid_until || '—'}</td><td>${badge(...(QSTATE[q.state] || [q.state, 'b-muted']))}</td>
        <td>${['active', 'notifying', 'frozen'].includes(q.state) ? `<button class="btn btn-sm btn-danger" onclick="reclaimApp(${q.app_id}, '${q.gpu_type}')">收回</button>` : '—'}</td></tr>`).join('') || emptyRow(10)}
      </tbody></table></div></div>
    ${filterBar}
    <div class="card"><div class="card-h"><h3>节点运维</h3><span class="sub">纳管 / 停止分配 / 下架 / 上架</span></div><div class="card-b table-wrap"><table class="tbl-fixed">
      <colgroup><col style="width:18%"><col style="width:12%"><col style="width:11%"><col style="width:24%"><col style="width:17%"><col style="width:18%"></colgroup>
      <thead><tr><th>节点</th><th>卡型</th><th>状态</th><th>设备分布</th><th>最近心跳</th><th>操作</th></tr></thead><tbody>
      ${nodeRows}
      </tbody></table></div></div>
    <div class="card"><div class="card-h"><h3>物理卡运维</h3><span class="sub">按物理卡（UUID）逐张运维 · 纳入 / 隔离 / 回池</span></div><div class="card-b">
      <div class="table-wrap"><table class="tbl-fixed">
      <colgroup><col style="width:16%"><col style="width:6%"><col style="width:11%"><col style="width:29%"><col style="width:10%"><col style="width:12%"><col style="width:16%"></colgroup>
      <thead><tr><th>节点</th><th>序号</th><th>卡型</th><th>UUID</th><th>状态</th><th>故障码</th><th>操作</th></tr></thead><tbody>
      ${deviceRows}
      </tbody></table></div>${devicePager}</div></div>`;
}
// 卡型钻取：配额视图内筛选该卡型的节点与设备
function filterOps(gpuType) { S.opsFilter = gpuType; S.devPage = 1; render(); }
function clearOpsFilter() { S.opsFilter = ''; S.devPage = 1; render(); }
function setDevPage(page) { S.devPage = page; render(); }
function setDevPageSize(size) { S.devPageSize = Number(size) || 10; S.devPage = 1; render(); }
function openOversellModal() {
  const qv = S.cache.qv;
  modal('授信层超卖配置', `<div class="note">授信层系数只约束「已审批应用配额上限之和」；运行时任务锁定仍受物理余量硬约束，<b>物理层任何情况下禁止超卖</b>。修改仅影响新审批申请，不追溯已生效配额，并写入审计日志。</div>
    <div class="row2"><div class="field"><label>超卖系数（1.0 – 1.5）</label><input id="oSell" type="number" step="0.05" min="1" max="1.5" value="${qv.oversell_ratio}"></div>
    <div class="field"><label>系统冗余预留（%，5 – 20）</label><input id="oRes" type="number" min="5" max="20" value="${qv.reserved_percent}"></div></div>
    <div class="desc">可授信上限 = 健康物理总量 × (1 − 冗余%) × 超卖系数。示例：A100 健康 8 卡 × 0.88 × 1.3 ≈ 9.15 卡。</div>`,
    `<button class="btn" onclick="closeModal()">取消</button><button class="btn btn-primary" onclick="saveOversell()">保存</button>`);
}
async function saveOversell() {
  try { await api('PUT', '/cp/config/oversell-ratio', { oversell_ratio: Number($('oSell').value), reserved_percent: Number($('oRes').value) }); closeModal(); toast('已保存并写入审计日志，仅影响新审批申请'); render(); } catch (e) { toast(e.message); }
}
async function syncReconcile() {
  try {
    const r = await api('POST', '/cp/resources/reconcile');
    if (!r.ok) { toast('对账跳过（监控源不可达，按 L4 保护规则不摘卡）：' + r.reason); return; }
    toast(`对账完成：扫描 ${r.devices_seen} 张设备，变化 ${r.changes.length} 项，配额视图已同步`); render();
  } catch (e) { toast(e.message); }
}
async function nodeAction(name, action) {
  const cfg = {
    admit:  { title: '纳管节点', confirmText: '确认纳入', danger: false, desc: `将节点 <b>${h(name)}</b> 验收通过并纳入资源池。`, impacts: ['物理总量增加，等待中的任务自动出队', '操作写入审计日志，可随时回退'] },
    cordon: { title: '停止分配（维护）', confirmText: '确认停止分配', danger: true, desc: `将节点 <b>${h(name)}</b> 置为维护状态。`, impacts: ['该节点设备退出可分配总量', '在途任务会被中断并归还配额，排队任务重新调度', '操作写入审计日志'] },
    remove: { title: '下架节点', confirmText: '确认下架', danger: true, desc: `将节点 <b>${h(name)}</b> 下架退役。`, impacts: ['节点设备退役并移出资源池', '在途任务会被中断并归还配额', '操作写入审计日志，可随时重新上架'] },
    relist: { title: '上架节点', confirmText: '确认上架', danger: false, desc: `将已下架节点 <b>${h(name)}</b> 重新上架并加入资源池。`, impacts: ['节点及其名下物理卡恢复健康并重新计入总量', '等待中的任务可重新调度到该节点', '操作写入审计日志'] },
  };
  const c = cfg[action];
  confirmAction({ ...c, onConfirm: async () => {
    try {
      const r = await api('POST', `/cp/resources/nodes/${encodeURIComponent(name)}/${action}`);
      const msg = action === 'admit' ? '节点已纳入资源池'
        : action === 'relist' ? `节点已上架${r.restored ? '，恢复 ' + r.restored + ' 张物理卡' : ''}`
        : `操作完成${r.interrupted ? '，中断任务 ' + r.interrupted + ' 个' : ''}`;
      toast(msg + '，配额总量已同步'); render();
    } catch (e) { toast(e.message); }
  }});
}
async function deviceAction(id, action) {
  const isIsolate = action === 'isolate';
  confirmAction({
    title: isIsolate ? '隔离故障物理卡' : '物理卡回池',
    confirmText: isIsolate ? '确认隔离' : '确认回池',
    danger: isIsolate,
    desc: isIsolate ? '将该物理卡标记为故障并隔离。' : '确认物理卡已修复并恢复分配。',
    impacts: isIsolate ? ['该卡退出总量（减 1 卡），不再参与调度', '受影响任务会被中断并归还配额', '保留故障记录，修复后可在物理卡运维中回池'] : ['该卡恢复健康并重新计入总量', '等待中的任务可重新调度到该卡', '操作写入审计日志'],
    onConfirm: async () => {
      try { const r = await api('POST', `/cp/resources/devices/${id}/${action}`); toast((isIsolate ? `物理卡已隔离${r.interrupted ? '，中断任务 ' + r.interrupted + ' 个' : ''}` : '物理卡已回池') + '，配额总量已同步'); render(); } catch (e) { toast(e.message); }
    },
  });
}
async function reclaimApp(appId, gpuType) {
  confirmAction({
    title: '收回应用配额', confirmText: '确认收回', danger: true,
    desc: `收回该应用的 <b>${h(gpuType)}</b> 配额。`,
    impacts: ['冻结新任务提交，清理排队中的任务', '等待在途任务自然排空后回收（不强制中断）', '回收后物理可用量增加，操作写入审计日志'],
    onConfirm: async () => {
      try { await api('POST', `/cp/apps/${appId}/quota/reclaim`, { gpu_type: gpuType }); toast('已启动回收：冻结 → 排空 → 回收'); render(); } catch (e) { toast(e.message); }
    },
  });
}

async function pageQueues() {
  const rows = await api('GET', '/cp/queues');
  const block = (scope, title) => {
    const list = rows.filter((r) => r.queue_scope === scope);
    return `<div class="card"><div class="card-h"><h3>${title}</h3><span class="sub">FIFO · 等待 ${list.length} 个</span></div><div class="card-b table-wrap"><table>
      <thead><tr><th>排队序</th><th>任务</th><th>应用</th><th>提交人</th><th>类型</th><th>卡型</th><th>需求</th><th>入队时间</th></tr></thead><tbody>
      ${list.map((r, i) => `<tr><td>${i + 1}</td><td class="mono">#${r.task_id}</td><td>${h(r.app_name)}</td><td>${h(r.user_name)}</td><td>${TASK_LABEL[r.task_type] || r.task_type}</td><td>${h(r.gpu_type)}</td><td>${r.required_gpu} 卡</td><td>${fmt(r.enqueue_at)}</td></tr>`).join('') || emptyRow(8, '队列为空')}
      </tbody></table></div></div>`;
  };
  $('view').innerHTML = pageHead('队列管理', '两级队列：应用内队列与物理池全局队列。') + block('app', '应用内队列') + block('global', '全局队列');
}

async function pageApproval() {
  const [qreqs, areqs] = await Promise.all([api('GET', '/cp/approval/requests'), api('GET', '/cp/app-applications')]);
  S.cache.qreqs = qreqs; S.cache.areqs = areqs;
  const pendQ = qreqs.filter((r) => r.state === 'pending'), doneQ = qreqs.filter((r) => r.state !== 'pending');
  const pendA = areqs.filter((r) => r.state === 'pending'), doneA = areqs.filter((r) => r.state !== 'pending');
  $('view').innerHTML = pageHead('审批管理', '算力配额申请与 API 接入申请待办。') + `
    <div class="card"><div class="card-h"><h3>待审批 · 算力配额申请</h3><span class="sub">通过时校验授信上限：Σ 生效上限 ≤ 健康总量 × (1−冗余) × 系数</span></div><div class="card-b table-wrap"><table>
      <thead><tr><th>编号</th><th>应用</th><th>类型 / 密级</th><th>申请上限</th><th>常驻保障</th><th>峰值依据</th><th>有效期</th><th>用途</th><th>提交人</th><th>操作</th></tr></thead><tbody>
      ${pendQ.map((r) => { const off = r.app_state && r.app_state !== 'active'; return `<tr><td class="mono">#${r.id}</td><td><b>${h(r.app_name)}</b> ${off ? '<span class="badge b-muted">已停用</span>' : ''}</td><td>${TYPE_LABEL[r.app_type] || r.app_type} · ${h(r.sec_level)}</td><td>${r.gpu_type} × ${r.limit_total} 卡</td><td>${r.reserved}</td><td>${r.peak_basis} 卡</td><td>${r.valid_months} 个月</td><td class="small">${h(r.purpose || '—')}</td><td>${h(r.owner_name)}</td>
        <td>${off ? '<button class="btn btn-sm" disabled title="应用已停用，不能通过该申请，请驳回">通过</button>' : `<button class="btn btn-sm btn-primary" onclick="openApproveQuota(${r.id})">通过</button>`} <button class="btn btn-sm btn-danger" onclick="openRejectModal('quota',${r.id})">驳回</button></td></tr>`; }).join('') || emptyRow(10, '暂无待审批算力申请')}
      </tbody></table></div></div>
    <div class="card"><div class="card-h"><h3>待审批 · 应用接入申请</h3><span class="sub">业务系统 API 集成</span></div><div class="card-b table-wrap"><table>
      <thead><tr><th>编号</th><th>业务系统</th><th>申请人 / 部门</th><th>密级</th><th>申请的逻辑模型</th><th>IP 白名单</th><th>用途</th><th>操作</th></tr></thead><tbody>
      ${pendA.map((r) => `<tr><td class="mono">#${r.id}</td><td><b>${h(r.app_name)}</b><div class="desc">${TYPE_LABEL[r.app_type] || r.app_type}</div></td><td>${h(r.owner_name)}</td><td>${badge(r.sec_level, r.sec_level === '秘密' ? 'b-bad' : 'b-info')}</td><td class="mono">${h(r.scopes || '—')}</td><td class="mono">${h(r.ip_whitelist || '仅内网')}</td><td class="small">${h(r.purpose || '—')}</td>
        <td><button class="btn btn-sm btn-primary" onclick="openApproveAccess(${r.id})">通过并生成凭证</button> <button class="btn btn-sm btn-danger" onclick="openRejectModal('access',${r.id})">驳回</button></td></tr>`).join('') || emptyRow(8, '暂无待审批接入申请')}
      </tbody></table></div></div>
    <div class="grid g2">
      <div class="card"><div class="card-h"><h3>已处理 · 算力申请</h3><span class="sub">通过且配额生效可收回</span></div><div class="card-b table-wrap"><table>
        <thead><tr><th>编号</th><th>应用</th><th>卡型 × 上限</th><th>状态</th><th>审批人 / 意见</th><th>操作</th></tr></thead><tbody>
        ${doneQ.map((r) => `<tr><td class="mono">#${r.id}</td><td>${h(r.app_name)}</td><td>${h(r.gpu_type)} × ${r.limit_total}</td><td>${badge(...(RSTATE[r.state] || [r.state, 'b-muted']))}</td><td class="small">${h(r.reviewer || '—')} ${h(r.review_comment || '')}</td><td>${r.state === 'approved' ? `<button class="btn btn-sm btn-danger" onclick="reclaimApp(${r.app_id}, '${r.gpu_type}')">收回配额</button>` : '—'}</td></tr>`).join('') || emptyRow(6)}
        </tbody></table></div></div>
      <div class="card"><div class="card-h"><h3>已处理 · 接入申请</h3><span class="sub">通过后已自动建应用</span></div><div class="card-b table-wrap"><table>
        <thead><tr><th>编号</th><th>业务系统</th><th>状态</th><th>审批人 / 意见</th></tr></thead><tbody>
        ${doneA.map((r) => `<tr><td class="mono">#${r.id}</td><td>${h(r.app_name)}</td><td>${badge(...(RSTATE[r.state] || [r.state, 'b-muted']))}</td><td class="small">${h(r.reviewer || '—')} ${h(r.review_comment || '')}</td></tr>`).join('') || emptyRow(4)}
        </tbody></table></div></div>
    </div>`;
}
function openApproveQuota(id) {
  const r = (S.cache.qreqs || []).find((x) => x.id === id);
  if (!r) return;
  if (r.app_state && r.app_state !== 'active') { toast('应用已停用，不能通过该算力申请，请驳回'); return; }
  modal('通过算力申请', `<div class="kv"><span class="k">应用</span><span class="v">${h(r.app_name)}</span></div>
    <div class="kv"><span class="k">申请</span><span class="v">${h(r.gpu_type)} 上限 ${r.limit_total} 卡（峰值依据 ${r.peak_basis} 卡，${r.valid_months} 个月）</span></div>
    <div class="kv"><span class="k">常驻保障</span><span class="v">${r.reserved} 卡</span></div>
    <div class="note mt12">通过后将按当前超卖系数校验授信上限；若超额会被拒绝并提示可授信余量。</div>
    <div class="field"><label>审批意见</label><textarea id="apComment" placeholder="可选"></textarea></div>`,
    `<button class="btn" onclick="closeModal()">取消</button><button class="btn btn-primary" onclick="doApproveQuota(${id})">确认通过</button>`);
}
async function doApproveQuota(id) {
  try { await api('POST', `/cp/approval/requests/${id}/approve`, { comment: $('apComment').value.trim() }); closeModal(); toast('已通过，配额上限生效'); render(); } catch (e) { toast(e.message); }
}
function openRejectModal(kind, id) {
  modal('驳回申请', `<div class="field"><label>驳回意见（必填）</label><textarea id="rjComment" placeholder="请说明驳回原因"></textarea></div>`,
    `<button class="btn" onclick="closeModal()">取消</button><button class="btn btn-danger" onclick="doReject('${kind}',${id})">确认驳回</button>`);
}
async function doReject(kind, id) {
  try {
    const path = kind === 'quota' ? `/cp/approval/requests/${id}/reject` : `/cp/app-applications/${id}/reject`;
    await api('POST', path, { comment: $('rjComment').value.trim() }); closeModal(); toast('已驳回'); render();
  } catch (e) { toast(e.message); }
}
function openApproveAccess(id) {
  const r = (S.cache.areqs || []).find((x) => x.id === id);
  modal('通过接入申请并生成凭证', `<div class="kv"><span class="k">业务系统</span><span class="v">${h(r.app_name)}</span></div>
    <div class="kv"><span class="k">申请人</span><span class="v">${h(r.owner_name)} · ${h(r.sec_level)}</span></div>
    <div class="field mt12"><label>允许的逻辑模型（逗号分隔，可核定调整）</label><input id="aaScopes" value="${h(r.scopes || '')}"></div>
    <div class="field"><label>来源 IP 白名单（CIDR，空表示仅平台内网）</label><input id="aaIp" value="${h(r.ip_whitelist || '')}"></div>
    <div class="field"><label>审批意见</label><textarea id="aaComment" placeholder="可选"></textarea></div>
    <div class="note mb0">通过后将自动创建业务应用并生成 AppKey / AppSecret，<b>Secret 仅本次展示</b>，平台只保存哈希。</div>`,
    `<button class="btn" onclick="closeModal()">取消</button><button class="btn btn-primary" onclick="doApproveAccess(${id})">确认通过</button>`);
}
async function doApproveAccess(id) {
  try {
    const res = await api('POST', `/cp/app-applications/${id}/approve`, { scopes: $('aaScopes').value.trim(), ip_whitelist: $('aaIp').value.trim(), comment: $('aaComment').value.trim() });
    showCredResult(res.app.name, res.app_key, res.app_secret, '接入申请已通过，业务应用已创建。');
  } catch (e) { toast(e.message); }
}

async function pageRoutes() {
  const data = await api('GET', '/cp/routes');
  S.cache.routes = data.rules;
  $('view').innerHTML = pageHead('模型路由配置', '逻辑模型名到候选物理后端的静态路由与 fallback 链。', `<button class="btn btn-primary" onclick="go('routes/new')">＋ 新增路由</button>`) + `
    <div class="card"><div class="card-h"><h3>逻辑模型路由规则</h3><span class="sub">变更全量渲染、原子下发到 LiteLLM</span></div><div class="card-b table-wrap"><table>
      <thead><tr><th>逻辑模型名</th><th>适用任务</th><th>密级上限</th><th>候选后端（按优先级）</th><th>fallback 链</th><th>状态</th><th>操作</th></tr></thead><tbody>
      ${data.rules.map((r) => `<tr><td><b class="mono">${h(r.logical_model)}</b></td><td>${h(r.task_type === 'all' ? '全部任务' : (TASK_LABEL[r.task_type] || r.task_type))}</td><td>${CLEARANCE[r.max_clearance] || r.max_clearance}</td>
        <td>${(r.candidates || []).slice().sort((a, b) => (a.priority || 99) - (b.priority || 99)).map((c) => `<span class="badge b-info mono" style="margin:1px">${h(c.backend_id)} · P${h(c.priority)} · W${h(c.weight)}</span>`).join(' ')}</td>
        <td class="mono small">${h((r.fallback || []).join(', ') || '—')}</td><td>${badge(r.enabled ? '启用' : '停用', r.enabled ? 'b-ok' : 'b-muted')}</td>
        <td><button class="btn btn-sm" onclick="go('routes/edit/${encodeURIComponent(r.logical_model)}')">编辑</button></td></tr>`).join('') || emptyRow(7)}
      </tbody></table></div></div>
    <div class="card"><div class="card-h"><h3>物理后端注册表</h3><span class="sub">模型部署成功后自动追加</span></div><div class="card-b table-wrap"><table>
      <thead><tr><th>后端 ID</th><th>物理模型</th><th>芯片</th><th>运行时</th><th>服务地址</th><th>密级上限</th><th>健康状态</th></tr></thead><tbody>
      ${data.backends.map((b) => `<tr><td class="mono">${h(b.backend_id)}</td><td>${h(b.model_name)}</td><td>${h(b.chip_type)}</td><td>${h(b.runtime)}</td><td class="mono small">${h(b.endpoint)}</td><td>${CLEARANCE[b.max_clearance] || b.max_clearance}</td><td>${badge(b.health, b.health === 'healthy' ? 'b-ok' : b.health === 'degraded' ? 'b-warn' : 'b-bad')}</td></tr>`).join('') || emptyRow(7)}
      </tbody></table></div></div>`;
}

function routeBackendLabel(b) {
  const st = b.health === 'healthy' ? '健康' : b.health === 'degraded' ? '降级' : '离线';
  return `${b.backend_id} · ${b.model_name} · ${b.chip_type} · ${CLEARANCE[b.max_clearance] || b.max_clearance} · ${st}`;
}
function routeBackendOptions(selected) {
  return `<option value="">请选择物理后端</option>` + (S.cache.backends || []).map((b) => `<option value="${h(b.backend_id)}" ${b.backend_id === selected ? 'selected' : ''}>${h(routeBackendLabel(b))}</option>`).join('');
}
function routeCandRow(c = {}) {
  return `<div class="rrow rgrid cand-grid">
    <select class="rc-backend" aria-label="物理后端">${routeBackendOptions(c.backend_id || '')}</select>
    <input type="number" class="rc-priority" min="1" max="99" step="1" value="${Number(c.priority || 1)}" aria-label="优先级" title="优先级，数字越小越先尝试">
    <input type="number" class="rc-weight" min="1" max="100" step="1" value="${Number(c.weight || 100)}" aria-label="权重" title="权重 1–100">
    <button type="button" class="btn btn-sm" onclick="this.closest('.rrow').remove()">移除</button>
  </div>`;
}
function routeFbRow(f = {}) {
  const bid = typeof f === 'string' ? f : (f.backend_id || '');
  return `<div class="rrow rgrid fb-grid">
    <select class="rb-backend" aria-label="fallback 后端">${routeBackendOptions(bid)}</select>
    <button type="button" class="btn btn-sm" title="上移" onclick="routeMoveRow(this,-1)">↑</button>
    <button type="button" class="btn btn-sm" title="下移" onclick="routeMoveRow(this,1)">↓</button>
    <button type="button" class="btn btn-sm" onclick="this.closest('.rrow').remove()">移除</button>
  </div>`;
}
window.routeAddCand = () => $('candRows').insertAdjacentHTML('beforeend', routeCandRow({}));
window.routeAddFb = () => $('fbRows').insertAdjacentHTML('beforeend', routeFbRow({}));
window.routeMoveRow = (btn, dir) => {
  const row = btn.closest('.rrow');
  const sib = dir < 0 ? row.previousElementSibling : row.nextElementSibling;
  if (!sib) return;
  if (dir < 0) row.parentNode.insertBefore(row, sib); else row.parentNode.insertBefore(sib, row);
};

async function pageRouteForm() {
  const route = currentRoute();
  const isNew = route === 'routes/new';
  const lm = isNew ? '' : decodeURIComponent(route.slice('routes/edit/'.length));
  const data = await api('GET', '/cp/routes');
  S.cache.routes = data.rules;
  S.cache.backends = data.backends || [];
  const rule = isNew ? null : S.cache.routes.find((x) => x.logical_model === lm);
  if (!isNew && !rule) { toast('路由规则不存在'); go('routes'); return; }
  const r = rule || { task_type: 'all', max_clearance: 2, candidates: [{}], fallback: [], enabled: true };
  const taskOpts = [['all', '全部任务'], ['inference', TASK_LABEL.inference], ['kb_qa', TASK_LABEL.kb_qa], ['agent', TASK_LABEL.agent], ['training', TASK_LABEL.training]]
    .map(([v, label]) => `<option value="${v}" ${r.task_type === v ? 'selected' : ''}>${h(label)}</option>`).join('');
  const cands = (r.candidates && r.candidates.length) ? r.candidates : [{}];
  $('view').innerHTML = pageHead(isNew ? '新增路由规则' : '编辑路由规则',
    isNew ? '创建逻辑模型到物理后端的路由与 fallback 链，保存后立即生效。' : `修改逻辑模型 ${lm} 的后端候选与回退顺序。`,
    `<button class="btn" onclick="go('routes')">← 返回列表</button>`) + `
    <div class="card" style="max-width:960px"><div class="card-h"><h3>基本信息</h3><span class="sub">逻辑模型名创建后不可修改</span></div><div class="card-b">
      <div class="row3">
        <div class="field"><label>逻辑模型名</label><input id="rfName" value="${h(lm)}" ${isNew ? '' : 'disabled'} placeholder="例如：general-chat" autocomplete="off"><div class="hint">2–64 位字母、数字、点、下划线或连字符</div></div>
        <div class="field"><label>适用任务类型</label><select id="rfType">${taskOpts}</select></div>
        <div class="field"><label>最大密级</label><select id="rfClr"><option value="1" ${r.max_clearance === 1 ? 'selected' : ''}>内部</option><option value="2" ${r.max_clearance === 2 ? 'selected' : ''}>秘密</option></select></div>
      </div>
      <div class="row3">
        <div class="field"><label>启用状态</label><select id="rfEnabled"><option value="true" ${r.enabled ? 'selected' : ''}>启用</option><option value="false" ${!r.enabled ? 'selected' : ''}>停用</option></select></div>
      </div>
    </div></div>
    <div class="card" style="max-width:960px"><div class="card-h"><h3>候选后端</h3><span class="sub">按优先级升序依次尝试，至少配置 1 个</span></div><div class="card-b">
      <div class="rgrid cand-grid rgrid-head"><span>物理后端</span><span>优先级</span><span>权重</span><span></span></div>
      <div id="candRows">${cands.map((c) => routeCandRow(c)).join('')}</div>
      <button type="button" class="btn btn-sm" onclick="routeAddCand()">＋ 添加候选后端</button>
    </div></div>
    <div class="card" style="max-width:960px"><div class="card-h"><h3>fallback 链</h3><span class="sub">候选后端均不可用时按顺序尝试，可留空</span></div><div class="card-b">
      <div class="rgrid fb-grid rgrid-head"><span>物理后端</span><span></span><span></span><span></span></div>
      <div id="fbRows">${(r.fallback || []).map((f) => routeFbRow(f)).join('')}</div>
      <button type="button" class="btn btn-sm" onclick="routeAddFb()">＋ 添加 fallback 后端</button>
    </div></div>
    <div class="note" style="max-width:960px">网关按请求密级过滤（请求密级 ≤ 逻辑模型上限且 ≤ 后端上限）、健康状态过滤；候选按优先级升序选择，失败后按 fallback 顺序回退。变更全量渲染、原子下发到 LiteLLM。</div>
    <div style="display:flex;gap:8px;max-width:960px;margin-top:12px">
      <button class="btn btn-primary" onclick="saveRouteForm()">${isNew ? '保存并创建' : '保存并下发'}</button>
      <button class="btn" onclick="go('routes')">取消</button>
    </div>`;
}

async function saveRouteForm() {
  try {
    const route = currentRoute();
    const isNew = route === 'routes/new';
    const lm = isNew ? $('rfName').value.trim() : decodeURIComponent(route.slice('routes/edit/'.length));
    if (!lm) throw new Error('请填写逻辑模型名');
    const candRows = [...document.querySelectorAll('#candRows .rrow')];
    if (!candRows.length) throw new Error('请至少添加一个候选后端');
    const candidates = candRows.map((row) => ({
      backend_id: row.querySelector('.rc-backend').value,
      priority: Number(row.querySelector('.rc-priority').value),
      weight: Number(row.querySelector('.rc-weight').value),
    }));
    if (candidates.some((c) => !c.backend_id)) throw new Error('请为每个候选行选择物理后端');
    if (candidates.some((c) => !Number.isInteger(c.priority) || c.priority < 1 || c.priority > 99)) throw new Error('优先级需为 1–99 的整数');
    if (candidates.some((c) => !Number.isInteger(c.weight) || c.weight < 1 || c.weight > 100)) throw new Error('权重需为 1–100 的整数');
    const fallback = [...document.querySelectorAll('#fbRows .rrow')].map((row) => row.querySelector('.rb-backend').value).filter(Boolean);
    const payload = { task_type: $('rfType').value, max_clearance: Number($('rfClr').value), candidates, fallback, enabled: $('rfEnabled').value === 'true' };
    if (isNew) {
      await api('POST', '/cp/routes', { logical_model: lm, ...payload });
      toast('路由规则已新增并下发');
    } else {
      await api('PUT', `/cp/routes/${encodeURIComponent(lm)}`, payload);
      toast('路由规则已更新并下发');
    }
    go('routes');
  } catch (e) { toast(e.message); }
}

async function pageUsers() {
  const users = await api('GET', '/cp/users');
  $('view').innerHTML = pageHead('用户与部门', '用户、部门、密级标签与 virtual key。') + `
    <div class="card"><div class="card-b table-wrap"><table>
      <thead><tr><th>ID</th><th>用户名</th><th>姓名</th><th>角色</th><th>部门</th><th>密级标签</th><th>virtual key</th></tr></thead><tbody>
      ${users.map((u) => `<tr><td class="mono">${u.id}</td><td class="mono">${h(u.username)}</td><td>${h(u.display_name)}</td><td>${badge(u.role === 'admin' ? '管理员' : '普通用户', u.role === 'admin' ? 'b-info' : 'b-muted')}</td><td>${h(u.dept_name)}</td><td>${badge(u.sec_level, u.sec_level === '秘密' ? 'b-bad' : 'b-info')}</td><td class="mono small">${h(u.virtual_key)}</td></tr>`).join('')}
      </tbody></table></div></div>`;
}

async function pageAudit() {
  const rows = await api('GET', '/cp/audit?limit=150');
  $('view').innerHTML = pageHead('审计日志', '任务、配额、审批、凭证、路由、模型部署与硬件处置操作全量留痕，只追加。') + `
    <div class="card"><div class="card-b table-wrap"><table>
      <thead><tr><th>时间</th><th>操作者</th><th>动作</th><th>对象</th><th>明细</th><th>结果</th></tr></thead><tbody>
      ${rows.map((r) => `<tr><td>${fmt(r.ts)}</td><td>${h(r.actor)}</td><td>${badge(r.action, 'b-info')}</td><td class="mono small">${h(r.target || '—')}</td><td class="mono small">${h(JSON.stringify(r.detail || {}))}</td><td>${badge(r.result, r.result === 'success' ? 'b-ok' : 'b-bad')}</td></tr>`).join('') || emptyRow(6)}
      </tbody></table></div></div>`;
}

// ================= 资源池监控 · 平台风格自渲染（数据源 HAMi-WebUI 实时对账） =================
function giB(v, total) {  // 生成占比条
  const p = total ? Math.max(0, Math.min(100, (v / total) * 100)) : 0;
  return `<div class="mon-usage-bar"><i style="width:${p.toFixed(1)}%"></i></div>`;
}
function healthBadge(health) {
  if (health === true) return badge('正常', 'b-ok');
  if (health === false) return badge('异常', 'b-bad');
  return badge('未知', 'b-muted');
}
function shortUuid(u, n) {
  u = String(u || '');
  return u.length > n ? u.slice(0, 6) + '…' + u.slice(-4) : u;
}

// ---- 集群概览 ----
async function pageMonOverview() {
  const d = await hamiSnapshot();
  const s = d.summary;
  const models = d.models;
  const maxModel = models.length ? models[0].count : 1;
  const wl = d.workloads || { total: 0, statusCounts: {}, items: [] };
  const running = (wl.statusCounts || {}).running || 0;
  const otherCount = Math.max(0, (wl.total || 0) - running);
  const simCount = (wl.items || []).filter((w) => w.simulated).length;
  const trendCard = (title) => `<div class="card mb12"><div class="card-h"><h3>${title}</h3><span class="sub">时间范围 1小时 / 3小时 / 24小时 / 7天</span></div>
    <div class="card-b"><div class="mon-trend">暂无指标数据（未部署 DCGM / 国产卡 exporter）<span class="axis"><span>-1h</span><span>现在</span></span></div></div></div>`;
  $('view').innerHTML = pageHead('集群概览', 'GPU 资源总量、节点与设备健康状态、GPU 型号分布与利用率趋势。数据来自 HAMi-WebUI 实时接口。', monitorActions(d)) + `
    <div class="grid g4 mb18">
      <div class="mon-kpi k-blue"><div class="k-label"><span class="k-ic">▦</span>节点数量</div><div class="k-num">${s.nodes}<small>台</small></div><div class="k-sub">可调度 ${s.schedulableNodes} · 就绪 ${s.readyNodes}</div></div>
      <div class="mon-kpi k-green"><div class="k-label"><span class="k-ic">◈</span>GPU 数量</div><div class="k-num">${s.devices}<small>张</small></div><div class="k-sub">正常 ${s.healthyDevices} · 异常 ${s.unhealthyDevices}</div></div>
      <div class="mon-kpi k-violet"><div class="k-label"><span class="k-ic">▤</span>工作负载</div><div class="k-num">${running}<small>个</small></div><div class="k-sub">运行中${simCount ? ` · 另有 ${simCount} 个模拟任务` : ''}</div></div>
      <div class="mon-kpi k-amber"><div class="k-label"><span class="k-ic">◫</span>GPU 型号</div><div class="k-num">${s.modelTypes}<small>种</small></div><div class="k-sub">异构算力统一纳管</div></div>
    </div>
    <div class="grid g3 mb18">
      <div class="card mb0"><div class="card-h"><h3>节点状态</h3><span class="sub">最近上报</span></div><div class="card-b">
        <div class="mon-legend"><span><i class="mon-dot" style="background:#2563eb"></i>可调度 <b>${s.schedulableNodes}</b></span><span><i class="mon-dot" style="background:#f59e0b"></i>暂不可调度 <b>${s.nodes - s.schedulableNodes}</b></span></div>
        <div class="mon-seg"><i style="width:${s.nodes ? (s.schedulableNodes / s.nodes * 100) : 0}%;background:#2563eb"></i><i style="flex:1;background:#f59e0b"></i></div></div></div>
      <div class="card mb0"><div class="card-h"><h3>GPU 状态</h3><span class="sub">按物理卡</span></div><div class="card-b">
        <div class="mon-legend"><span><i class="mon-dot" style="background:#16a34a"></i>正常 <b>${s.healthyDevices}</b></span><span><i class="mon-dot" style="background:#dc2626"></i>异常 <b>${s.unhealthyDevices}</b></span></div>
        <div class="mon-seg"><i style="width:${s.devices ? (s.healthyDevices / s.devices * 100) : 0}%;background:#16a34a"></i><i style="flex:1;background:#dc2626"></i></div></div></div>
      <div class="card mb0"><div class="card-h"><h3>工作负载状态</h3><span class="sub">按负载分组</span></div><div class="card-b">
        <div class="mon-legend"><span>运行中 <b>${running}</b></span><span>其他 <b>${otherCount}</b></span></div>
        <div class="note mb0" style="margin-top:10px">${running ? `当前运行中 ${running} 个工作负载。` : '当前无运行中的推理 / 训练负载；历史模拟任务见「工作负载」页。'}</div></div></div>
    </div>
    <div class="grid g2 mb18">
      <div class="card mb0"><div class="card-h"><h3>GPU 型号分布</h3><span class="sub">共 ${s.devices} 张 · ${s.modelTypes} 种型号</span></div><div class="card-b">
        ${models.map((m) => `<div class="mon-bar-row"><div class="mon-name" title="${h(m.name)}">${h(m.name)}</div><div class="mon-track"><i style="width:${(m.count / maxModel * 100).toFixed(1)}%"></i></div><div class="mon-val">${m.count} 张 · ${m.pct}%</div></div>`).join('') || '<div class="mon-empty">暂无设备</div>'}
      </div></div>
      <div class="card mb0"><div class="card-h"><h3>配额占用率</h3><span class="sub">按卡型 · 控制面强一致账本</span></div><div class="card-b">
        ${(() => {
          const a = d.allocation || {byType:{},computePct:0};
          const rows = Object.entries(a.byType || {}).map(([gt, v]) =>
            `<div class="mon-bar-row"><div class="mon-name" title="${h(gt)}">${h(gt)}</div><div class="mon-track"><i style="width:${v.pct}%"></i></div><div class="mon-val">${v.used}/${v.total} · ${v.pct}%</div></div>`).join('');
          return rows || '<div class="mon-empty">暂无配额数据</div>';
        })()}
        <div class="note mb0" style="margin-top:8px">占用率 =（已用 + 锁定）/ 物理总量，来自控制面配额账本；物理利用率、温度需 exporter，无数据源时显示 --。</div>
      </div></div>
    </div>
    ${trendCard('GPU 算力趋势')}
    ${trendCard('GPU 显存趋势')}`;
}

// ---- 节点管理 ----
async function pageMonNodes() {
  const d = await hamiSnapshot();
  const nodes = d.nodes;
  const prov = d.providers;
  const schedulable = d.summary.schedulableNodes;
  $('view').innerHTML = pageHead('节点管理', '集群节点状态、卡型与算力 / 显存分配。数据来自 HAMi-WebUI 实时接口（节点 IP、状态、Kubelet 版本与原生一致）。', monitorActions(d)) + `
    <div class="grid g3 mb18">
      <div class="card mb0"><div class="card-h"><h3>节点厂商分布</h3><span class="sub">${nodes.length} 台节点</span></div><div class="card-b">
        ${prov.map((p) => `<div class="mon-bar-row"><div class="mon-name">${h(p.name)}</div><div class="mon-track"><i style="width:${p.pct}%"></i></div><div class="mon-val">${p.count} (${p.pct}%)</div></div>`).join('') || '<div class="mon-empty">暂无节点</div>'}
      </div></div>
      <div class="card mb0"><div class="card-h"><h3>节点算力 Top5</h3><span class="sub">分配率</span></div><div class="card-b"><div class="mon-empty">暂无数据（未启用指标采集）</div></div></div>
      <div class="card mb0"><div class="card-h"><h3>节点显存 Top5</h3><span class="sub">占用率</span></div><div class="card-b"><div class="mon-empty">暂无数据（未启用指标采集）</div></div></div>
    </div>
    <div class="card"><div class="card-h">
      <h3>节点列表</h3>
      <div class="mon-filter">
        <span class="small muted">全部 ${nodes.length}</span>
        <button class="mon-chip active">可调度 ${schedulable}</button>
        <button class="mon-chip">暂不可调度 ${nodes.length - schedulable}</button>
      </div></div>
      <div class="card-b table-wrap"><table>
        <thead><tr><th>节点名称</th><th>状态</th><th>节点 IP</th><th>卡型</th><th>卡数</th><th>算力分配</th><th>显存分配</th><th>Kubelet</th></tr></thead><tbody>
        ${nodes.map((n) => `<tr>
          <td><span class="mon-node-name">${h(n.name)}</span></td>
          <td>${badge(n.schedulable ? '可调度' : '暂不可调度', n.schedulable ? 'b-ok' : 'b-warn')}</td>
          <td class="mono small">${h(n.ip || '—')}</td>
          <td>${h((n.types || []).join(', ') || '—')}</td>
          <td>${n.cardCnt}</td>
          <td class="muted">--</td><td class="muted">--</td>
          <td class="mono small">${h(n.kubeletVersion || '—')}</td></tr>`).join('') || emptyRow(8)}
        </tbody></table>
        <div class="small muted" style="padding-top:10px">共 ${nodes.length} 条数据 · 每页 10 条</div>
      </div></div>`;
}

// ---- 算力管理 ----
async function pageMonAccelerators() {
  const d = await hamiSnapshot();
  const devices = d.devices;
  const models = d.models;
  const maxModel = models.length ? models[0].count : 1;
  const pctOf = (x, usedKey, totalKey) => {
    const used = x[usedKey], total = x[totalKey];
    return (used != null && total) ? Math.min(100, Math.max(0, used / total * 100)) : 0;
  };
  const topCore = devices.slice().sort((a, b) => pctOf(b, 'coreUsed', 'coreTotal') - pctOf(a, 'coreUsed', 'coreTotal')).slice(0, 5);
  const topMem = devices.slice().sort((a, b) => pctOf(b, 'memoryUsed', 'memoryTotal') - pctOf(a, 'memoryUsed', 'memoryTotal')).slice(0, 5);
  const dispUuid = (x) => (x.provider === 'Hygon' && /^\d+$/.test(String(x.uuid || ''))) ? 'HCU-' + x.uuid : x.uuid;
  const rankRow = (title, list, usedKey, totalKey) => `<div class="card mb0"><div class="card-h"><h3>${title}</h3><span class="sub">分配率 Top5</span></div><div class="card-b">
    ${list.map((x, i) => {
      const p = pctOf(x, usedKey, totalKey);
      return `<div class="mon-bar-row"><span class="mon-rank ${i === 0 ? 'top' : ''}">${i + 1}</span><div class="mon-name" title="${h(dispUuid(x))}">${h(shortUuid(dispUuid(x), 16))}</div><div class="mon-track"><i style="width:${p.toFixed(1)}%"></i></div><div class="mon-val">${p.toFixed(0)}%</div></div>`;
    }).join('') || '<div class="mon-empty">暂无数据</div>'}
  </div></div>`;
  $('view').innerHTML = pageHead('算力管理', '物理加速卡清单、型号分布、健康状态与算力 / 显存分配。数据来自 HAMi-WebUI 实时接口，温度取自设备遥测，无 exporter 时显示 --。', monitorActions(d)) + `
    <div class="grid g3 mb18">
      <div class="card mb0"><div class="card-h"><h3>GPU 型号分布</h3><span class="sub">共 ${d.summary.devices} 张 · ${d.summary.modelTypes} 种型号</span></div><div class="card-b">
        ${models.map((m) => `<div class="mon-bar-row"><div class="mon-name">${h(m.name)}</div><div class="mon-track"><i style="width:${(m.count / maxModel * 100).toFixed(1)}%"></i></div><div class="mon-val">${m.count} (${m.pct}%)</div></div>`).join('')}
      </div></div>
      ${rankRow('GPU 算力 Top5', topCore, 'coreUsed', 'coreTotal')}
      ${rankRow('GPU 显存 Top5', topMem, 'memoryUsed', 'memoryTotal')}
    </div>
    <div class="card"><div class="card-h">
      <h3>加速卡列表</h3>
      <div class="mon-filter"><button class="mon-chip active">全部 ${devices.length}</button><button class="mon-chip">正常 ${d.summary.healthyDevices}</button><button class="mon-chip">异常 ${d.summary.unhealthyDevices}</button></div>
      </div>
      <div class="card-b table-wrap"><table>
        <thead><tr><th>GPU UUID</th><th>状态</th><th>温度</th><th>切分方式</th><th>所属节点</th><th>算力 余/总量</th><th>算力分配</th><th>显存 余/总量</th><th>显存分配</th></tr></thead><tbody>
        ${devices.map((x) => {
          const vgFree = (x.vgpuTotal || 0) - (x.vgpuUsed || 0);
          const memFree = ((x.memoryTotal || 0) - (x.memoryUsed || 0)) / 1024;
          const memTotal = (x.memoryTotal || 0) / 1024;
          const modeTxt = x.mode === 'hami-core' ? 'HAMi-core 模式' : (x.mode || '--');
          return `<tr>
            <td><div class="mon-uuid">${h(shortUuid(dispUuid(x), 18))}</div><div class="mon-model-sub">${x.provider === 'Ascend' ? 'NPU' : 'GPU'} 型号：${h(x.model || '—')}</div></td>
            <td>${healthBadge(x.health)}</td>
            <td class="muted">--</td>
            <td>${modeTxt === '--' ? '<span class="muted">--</span>' : badge(modeTxt, 'b-info')}</td>
            <td>${h(x.node || '—')}</td>
            <td class="small">${vgFree} / ${x.vgpuTotal || 0}<div class="mon-model-sub">可分配 / 总量</div></td>
            <td style="min-width:90px">${x.coreUsed == null ? '<span class="muted">--</span>' : giB(x.coreUsed, x.coreTotal) + '<span class="small muted">' + (x.coreTotal ? Math.round(x.coreUsed / x.coreTotal * 100) : 0) + '%</span>'}</td>
            <td class="small">${Math.round(memFree)} / ${Math.round(memTotal)} GiB<div class="mon-model-sub">可分配 / 总量</div></td>
            <td style="min-width:90px">${x.memoryUsed == null ? '<span class="muted">--</span>' : giB(x.memoryUsed, x.memoryTotal) + '<span class="small muted">' + (x.memoryTotal ? Math.round(x.memoryUsed / x.memoryTotal * 100) : 0) + '%</span>'}</td></tr>`;
        }).join('') || emptyRow(9)}
        </tbody></table>
        <div class="small muted" style="padding-top:10px">共 ${devices.length} 条数据 · 每页 10 条</div>
      </div></div>`;
}

// ---- 工作负载 ----
const WL_STATE = { running: ['运行中', 'b-ok'], starting: ['启动中', 'b-info'], pending: ['待调度', 'b-warn'], failed: ['异常', 'b-bad'], completed: ['已完成', 'b-muted'] };
async function pageMonWorkloads() {
  const d = await hamiSnapshot();
  const wl = d.workloads || { total: 0, statusCounts: {}, items: [] };
  const items = wl.items || [];
  const cnt = (k) => (k in (wl.statusCounts || {}) ? wl.statusCounts[k] : 0);
  const nsEntries = Object.entries(wl.namespaceMemoryMib || {}).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const nsMax = nsEntries.length ? nsEntries[0][1] : 1;
  const top5 = items.filter((w) => w.memoryMib).sort((a, b) => b.memoryMib - a.memoryMib).slice(0, 5);
  const topMax = top5.length ? top5[0].memoryMib : 1;
  const fmtMem = (mib) => mib >= 1024 ? `${(mib / 1024).toFixed(mib % 1024 ? 1 : 0)} GiB` : `${mib} MiB`;
  $('view').innerHTML = pageHead('工作负载', '按命名空间统计 GPU / 显存分配，展示运行负载与调度信息。数据来自 HAMi-WebUI 实时接口，并附带平台本地模拟任务。', monitorActions(d)) + `
    <div class="grid g2 mb18">
      <div class="card mb0"><div class="card-h"><h3>命名空间 GPU 分配分布</h3><span class="sub">显存 · GiB</span></div><div class="card-b">
        ${nsEntries.length
          ? nsEntries.map(([ns, mib]) => `<div class="mon-bar-row"><div class="mon-name">${h(ns)}</div><div class="mon-track"><i style="width:${(mib / nsMax * 100).toFixed(1)}%"></i></div><div class="mon-val">${fmtMem(mib)}</div></div>`).join('')
          : '<div class="mon-empty">暂未分配显存</div>'}
      </div></div>
      <div class="card mb0"><div class="card-h"><h3>工作负载 GPU 分配 Top5</h3><span class="sub">按显存占用</span></div><div class="card-b">
        ${top5.map((w, i) => `<div class="mon-bar-row"><span class="mon-rank ${i === 0 ? 'top' : ''}">${i + 1}</span><div class="mon-name" title="${h(w.name)}">${h(w.name)}<span class="muted" style="font-weight:400"> · ${h(w.namespace || '')}</span></div><div class="mon-track"><i style="width:${((w.memoryMib || 0) / topMax * 100).toFixed(1)}%"></i></div><div class="mon-val">${fmtMem(w.memoryMib || 0)}</div></div>`).join('') || '<div class="mon-empty">暂无数据</div>'}
      </div></div>
    </div>
    <div class="card"><div class="card-h">
      <h3>负载列表</h3>
      <div class="mon-filter">
        <button class="mon-chip active">全部 ${wl.total}</button>
        <button class="mon-chip">待调度 ${cnt('pending')}</button>
        <button class="mon-chip">启动中 ${cnt('starting')}</button>
        <button class="mon-chip">运行中 ${cnt('running')}</button>
        <button class="mon-chip">已完成 ${cnt('completed')}</button>
        <button class="mon-chip">异常 ${cnt('failed')}</button>
      </div></div>
      <div class="card-b table-wrap"><table>
        <thead><tr><th>工作负载</th><th>状态</th><th>算力配置</th><th>节点</th><th>创建时间</th></tr></thead><tbody>
        ${items.map((w) => {
          const st = WL_STATE[w.state] || [w.state || '—', 'b-info'];
          let sub, cfg;
          if (w.simulated) {
            sub = [w.appName, TASK_LABEL[w.taskType] || w.taskType].filter(Boolean).join(' · ');
            cfg = `${w.deviceCount || 0} 卡${w.gpuType ? ` · ${h(w.gpuType)}` : ''}`;
          } else {
            sub = [w.kind || 'ReplicaSet', w.namespace].filter(Boolean).join(' / ');
            const cores = (w.computeCores != null && w.coresKnown !== false) ? (w.computeCores / 100).toFixed(1).replace(/\.0$/, '') : '--';
            cfg = `${w.deviceCount || 0} 卡 · ${cores} 核${w.memoryMib ? ` · ${fmtMem(w.memoryMib)}` : ''}`;
          }
          return `<tr>
            <td><span class="mon-node-name">${h(w.name || w.workloadName || '—')}</span><div class="mon-model-sub">${h(sub || '')}${w.simulated ? ' · 平台模拟任务' : ''}</div></td>
            <td>${badge(...st)}${w.podName ? `<div class="mon-model-sub">${h(w.podName)}</div>` : ''}</td>
            <td class="small">${cfg}</td>
            <td>${h(w.node || '—')}</td>
            <td class="small">${fmt(w.createdAt)}</td></tr>`;
        }).join('') || emptyRow(5, '暂无工作负载（在「新建任务」提交后可在此查看模拟任务）')}
        </tbody></table>
        <div class="small muted" style="padding-top:10px">共 ${wl.total} 条数据</div>
      </div></div>`;
}

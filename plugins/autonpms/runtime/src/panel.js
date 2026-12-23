const $ = selector => document.querySelector(selector);
const stages = {
  'pending-plan': '待补充计划', 'workitem-decision': '待人工决策',
  'local-acceptance': '本地验收', 'local-repair': '本地修复',
  'pending-analysis': '待分析', 'pending-notification': '待通知', 'awaiting-create-approval': '待确认建单',
  'create-approved': '待建单', 'create-rejected': '已拒绝', 'workitem-created': '已建单',
  'workitem-in-progress': '交付中', 'workitem-canceled': '已取消', 'pending-validation': '待验收',
  'workitem-deleted': '工单已删除', 'workitem-recovering': '恢复中', 'workitem-abnormal': '需人工处理',
  'validation-failed': '验收失败', 'pending-merge-approval': '待合入', resolved: '已解决', history: '历史记录'
};
const time = value => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '暂无';
const duration = ms => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(n => String(n).padStart(2, '0')).join(':');
};
function node(tag, text) {
  const item = document.createElement(tag);
  item.textContent = text;
  return item;
}

let state;
let selected;
let logs = false;
let dirty = false;
let agentDirty = false;
let rulesDirty = false;
const rulesForm = $('#rulesForm');
const rulesStatus = $('#rulesStatus');
function fillRules(filters) {
  for (const control of rulesForm.querySelectorAll('[name]')) {
    const value = filters[control.name];
    control.value = Array.isArray(value) ? value.join('，') : value ?? (control.name === 'timeField' ? 'createdAt' : '');
  }
}
rulesForm.oninput = () => {
  rulesDirty = true;
  rulesStatus.textContent = '未保存';
};
$('#clearRules').onclick = () => {
  fillRules({});
  rulesForm.oninput();
};
rulesForm.onsubmit = event => {
  event.preventDefault();
  const filters = {};
  for (const [key, value] of new FormData(rulesForm)) {
    if (key.endsWith('Keywords')) {
      filters[key] = value.split(/[,，]/).map(item => item.trim()).filter(Boolean);
    } else if (value) {
      filters[key] = key === 'recentDays' ? Number(value) : value;
    }
  }
  if (filters.startDate && filters.endDate && filters.startDate > filters.endDate) {
    rulesStatus.textContent = '开始日期不能晚于结束日期';
    return;
  }
  update('filters?' + new URLSearchParams({ filters: JSON.stringify(filters) }));
};
let pending = false;
const filter = $('#filter');
filter.add(new Option('全部状态', ''));
for (const [key, label] of Object.entries(stages)) {
  filter.add(new Option(label, key));
}

function show(bug) {
  selected = new URLSearchParams({ id: bug.id, version: state.version });
  $('#title').textContent = '#' + bug.id + ' ' + bug.title;
  $('#detail').textContent = [bug.issue?.reason, bug.issue?.notificationError,
    bug.issue?.notifiedAt && '已发送钉钉异常提醒', bug.feedback && '本次打回问题：' + bug.feedback, bug.summary,
    ...(bug.reproductionSteps || []).map((step, i) => (i + 1) + '. ' + step),
    bug.branch, ...(bug.plan || []), bug.validation, bug.report, ...(bug.repositories || []).map(r => (r.name || r.path) + ' · ' + r.branch),
    ...(bug.criteria || []), ...(bug.uncertainties || [])].filter(Boolean).join('\n\n') || '暂无分析记录';
  for (const button of document.querySelectorAll('dialog [data-action]')) {
    button.hidden = bug.stage !== 'awaiting-create-approval';
  }
  $('dialog').showModal();
}

function list() {
  if (!state) {
    return;
  }
  filter.hidden = logs;
  $('#events').setAttribute('aria-pressed', logs);
  $('#list').setAttribute('aria-pressed', !logs);
  const table = node('table', '');
  const header = table.createTHead().insertRow();
  for (const title of logs ? ['时间', '事件'] : ['编号', '缺陷', '处理状态', '工单']) {
    header.append(node('th', title));
  }
  const body = table.createTBody();
  if (logs) {
    for (const event of state.logs) {
      body.insertRow().append(node('td', time(event.time)), node('td', event.message));
    }
  } else {
    for (const bug of state.bugs) {
      if (filter.value && bug.stage !== filter.value) {
        continue;
      }
      const link = node('button', bug.title || '查看详情');
      link.onclick = () => show(bug);
      const title = node('td', '');
      title.append(link);
      body.insertRow().append(node('td', '#' + bug.id), title, node('td', stages[bug.stage] || bug.stage), node('td', bug.workitem || '–'));
    }
  }
  $('#content').replaceChildren(body.rows.length ? table : node('p', '暂无记录'));
}

function tick() {
  if (!state) {
    return;
  }
  const now = Date.now();
  $('#metrics').replaceChildren(...[
    ['会话心跳', state.busy ? duration(now - state.sessionHeartbeat) + ' 前' : '空闲'],
    ['上次任务', time(state.last?.time)], ['执行结果', state.last?.message || '暂无'],
    ['运行时长', duration(now - state.started)], ['最近心跳', duration(now - state.heartbeat) + ' 前']
  ].map(([key, value]) => {
    const div = node('div', '');
    div.append(node('dt', key), node('dd', value));
    return div;
  }));
}

function render(data) {
  const changed = !state || state.version !== data.version || state.logs[0]?.time !== data.logs[0]?.time;
  state = data;
  $('#streamState').textContent = '钉钉回复 · ' + (data.dingTalkStream || '未开启');
  if (!$('#login').disabled) {
    $('#loginState').textContent = data.login ? data.login.status + ' · ' + time(data.login.checkedAt) : '未检测';
  }
  if (!rulesDirty && data.filters) {
    fillRules(data.filters);
  }
  $('#service').textContent = '服务在线 · PID ' + data.pid;
  const phase = { scan: '本地扫描中', tick: '模型巡检中', inbox: '处理钉钉消息中' };
  $('#phase').textContent = phase[data.phase] || (data.busy ? '会话巡检中' :
    data.agent === 'off' ? '后台调度已关闭' : data.agent + ' · 等待消息或扫描');
  if (!agentDirty) {
    $('#agent').value = data.agent;
  }
  $('#applyAgent').disabled = $('#agent').value === data.agent;
  if (!dirty) {
    $('#seconds').value = data.interval / 1000;
  }
  $('#counts').replaceChildren(...['pending-analysis', 'awaiting-create-approval', 'workitem-in-progress',
    'pending-validation', 'pending-merge-approval'].map(key => {
    const item = node('button', stages[key]);
    item.append(node('b', data.counts[key] || 0));
    item.onclick = () => {
      logs = false;
      filter.value = key;
      list();
    };
    return item;
  }));
  tick();
  if (changed) {
    list();
  }
}

async function update(action = 'status') {
  if (pending && action === 'status') {
    return;
  }
  const request = {};
  pending = request;
  try {
    const read = action === 'status';
    const response = await fetch('/api/' + action, {
      method: read ? 'GET' : 'POST', headers: { 'X-Autonpms': read ? 'panel' : state?.instance },
      signal: AbortSignal.timeout(4000)
    });
    const data = await response.json();
    if (request !== pending) {
      return;
    }
    if (!response.ok) {
      window.alert(data.error);
      return;
    }
    $('#error').textContent = data.warning || '';
    if (action.startsWith('agent?')) {
      agentDirty = false;
    }
    if (action.startsWith('filters?')) {
      rulesDirty = false;
      rulesStatus.textContent = '已保存，下一轮生效';
    }
    if (action.startsWith('interval')) {
      dirty = false;
      $('#saved').textContent = '已保存';
    }
    render(data);
  } catch {
    $('#error').textContent = '无法连接管理服务，正在重试';
    $('#service').textContent = '连接中断';
    $('#phase').textContent = '巡检状态未知';
    state = null;
    $('#metrics').replaceChildren();
    $('main > .row .actions').querySelectorAll('button').forEach(button => { button.disabled = true; });
  } finally {
    if (pending === request) {
      pending = false;
    }
  }
}

$('#login').onclick = async () => {
  $('#login').disabled = true;
  $('#loginState').textContent = '正在打开登录窗口';
  try {
    const response = await fetch('/api/login', { method: 'POST', headers: { 'X-Autonpms': state.instance } });
    const data = await response.json();
    if (!response.ok) {
      window.alert(data.error);
    }
  } catch {
    window.alert('登录服务连接失败');
  } finally {
    $('#login').disabled = false;
    update();
  }
};
$('#agent').onchange = () => {
  agentDirty = $('#agent').value !== state?.agent;
  $('#applyAgent').disabled = !state || !agentDirty;
};
$('#applyAgent').onclick = () => update('agent?mode=' + $('#agent').value);
$('#close').onclick = () => $('dialog').close();
$('#list').onclick = () => { logs = false; list(); };
$('#events').onclick = () => { logs = true; list(); };
filter.onchange = list;
$('#seconds').oninput = () => { dirty = true; $('#saved').textContent = ''; };
$('#settings').onsubmit = event => {
  event.preventDefault();
  update('interval?ms=' + Math.round($('#seconds').valueAsNumber * 1000));
};
for (const button of document.querySelectorAll('[data-action]')) {
  button.onclick = () => {
    let action = button.dataset.action;
    if (button.closest('dialog')) {
      if (!confirm('确认' + button.textContent + ' #' + selected.get('id') + '？')) {
        return;
      }
      action += '?' + selected;
      $('dialog').close();
    }
    update(action);
  };
}
update();
setInterval(update, 3000);
setInterval(tick, 1000);

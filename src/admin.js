const el = (id) => document.getElementById(id);
let demo = false;

async function api(path, method = 'GET', body) {
  const req = { method };
  if (method !== 'GET') {
    req.headers = { 'Content-Type': 'application/json' };
    req.body = JSON.stringify(body ?? {});
  }
  const response = await fetch('/api/' + path, req);
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error);
  return payload;
}

function message(text, error = false) {
  el('status').textContent = text;
  el('status').classList.toggle('error', error);
}

function task(handler) {
  return async (event) => {
    event.preventDefault();
    const button = event.submitter ?? (event.currentTarget.tagName === 'BUTTON' ? event.currentTarget : null);
    if (button) button.disabled = true;
    message('');
    try { await handler(event); }
    catch (error) { message(error.message, true); el('status').focus(); }
    finally { if (button) button.disabled = false; }
  };
}

function showWorkspace(show) {
  el('login-panel').hidden = show;
  el('logout').hidden = !show;
  el('workspace').hidden = !show;
  if (!show) {
    for (const id of ['users', 'history', 'published', 'bot-result', 'report-result', 'alert-result']) el(id).replaceChildren();
    for (const form of el('workspace').querySelectorAll('form')) form.reset();
    el('login').reset();
  }
}

async function refresh() {
  const state = await api('state');
  const users = el('users');
  users.replaceChildren();
  for (const user of state.users) {
    const row = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary';
    button.textContent = user.name + (user.active ? '' : '（停用）');
    button.addEventListener('click', () => {
      const form = el('user').elements;
      for (const key of ['id', 'name', 'role']) form.namedItem(key).value = user[key];
      for (const key of ['active', 'notify']) form.namedItem(key).checked = Boolean(user[key]);
      form.namedItem('id').focus();
    });
    row.append(button);
    users.append(row);
  }
  const announcement = el('announcement').elements;
  announcement.namedItem('date').value = state.draft?.date ?? state.published?.date ?? '';
  announcement.namedItem('body').value = state.draft?.body ?? state.published?.body ?? '';
  el('published').textContent = state.published ? '已發布｜' + state.published.date : '尚未發布';
  const history = el('history');
  history.replaceChildren();
  for (const entry of state.history) {
    const row = document.createElement('li');
    row.textContent = '回報日期 ' + entry.date + ' · 發布於 ' + new Date(entry.published_at).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' });
    history.append(row);
  }
}

const fields = (id) => Object.fromEntries(new FormData(el(id)));
el('login').addEventListener('submit', task(async () => {
  await api('login', 'POST', fields('login'));
  el('login').reset();
  await refresh();
  showWorkspace(true);
}));
el('logout').addEventListener('click', task(async () => {
  await api('logout', 'POST');
  showWorkspace(false);
}));
el('user').addEventListener('submit', task(async () => {
  const data = fields('user');
  await api('users', 'PUT', { ...data, active: data.active === 'on', notify: data.notify === 'on' });
  message('已儲存綁定');
  await refresh();
}));
el('remove-user').addEventListener('click', task(async () => {
  await api('users', 'DELETE', { id: fields('user').id });
  el('user').reset();
  message('已移除綁定');
  await refresh();
}));
el('announcement').addEventListener('submit', task(async (event) => {
  const publish = event.submitter?.value === 'publish';
  await api(publish ? 'publish' : 'draft', publish ? 'POST' : 'PUT', fields('announcement'));
  message(publish ? '已發布公告' : '已儲存草稿');
  await refresh();
}));
el('report').addEventListener('submit', task(async () => {
  const result = await api('report', 'POST', fields('report'));
  el('report-result').textContent = result.text;
  for (let i = 0; i < 4; i++) el('report').elements.namedItem('field' + i).value = result.fields[i];
}));
el('save-manual').addEventListener('click', task(async () => {
  const { name, start, end, field0, field1, field2, field3 } = fields('report');
  await api('report', 'PUT', { name, start, end, fields: [field0, field1, field2, field3] });
  message('已儲存人工補充');
}));
el('try-bot').addEventListener('submit', task(async () => {
  el('bot-result').textContent = (await api('demo', 'POST', fields('try-bot'))).text;
}));
el('check-alerts').addEventListener('click', task(async () => {
  const result = await api('check-alerts', 'POST');
  el('alert-result').textContent = result.seeded ? '比對基準已建立。' :
    `本次有異動的收件人 ${result.recipients} 位｜${demo ? '模擬' : ''}送出 ${result.sent} 則｜待重試 ${result.pending} 則｜失敗 ${result.failed} 則`;
}));

(async () => {
  demo = (await api('mode')).demo;
  el('mode').textContent = demo ? '本機示範 · 虛構資料 · 重啟後重置' : '管理後台';
  el('password-label').hidden = demo;
  el('login').elements.namedItem('password').required = !demo;
  el('demo-panel').hidden = !demo;
  el('demo-link').hidden = !demo;
  try { await refresh(); showWorkspace(true); }
  catch (error) { if (error.message !== '請先登入後台') message(error.message, true); }
})().catch((error) => message(error.message, true));

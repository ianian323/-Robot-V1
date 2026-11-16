import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { answer, reportText } from '../src/bot.mjs';
import { normalizeSource } from '../src/source.mjs';
import { openStore } from '../src/store.mjs';
import { makeService, lineMessages } from '../src/server.mjs';

const raw = JSON.parse(await readFile(new URL('../examples/source.json', import.meta.url), 'utf8'));
const fixtures = normalizeSource(raw);
const user = { id: 'DEMO-STAFF', name: '客服小安', role: 'staff', active: true, notify: true };

test('欄位對照可替換來源並拒絕格式錯誤', () => {
  const row = { ...raw.cases[0], 負責人: user.name, 分類: '一般工單' };
  delete row.assignee;
  delete row.type;
  const config = { fields: { cases: '工單', case: { assignee: '負責人', type: '分類' } }, typeMap: { 一般工單: 'general' } };
  const result = normalizeSource({ 工單: [row], shipments: [] }, config);
  assert.equal(result.cases[0].assignee, user.name);
  assert.equal(result.cases[0].type, 'general');
  assert.throws(() => normalizeSource({ 工單: [{ ...row, createdAt: '2026-02-30' }], shipments: [] }, config));
});

test('角色範圍、公告草稿及人工欄位', async () => {
  const store = openStore(':memory:');
  try {
    store.saveUser(user);
    store.saveUser({ id: 'DEMO-USER', name: '同事', role: 'user', active: true, notify: false });
    let reads = 0;
    const ctx = { store, readSource: async () => { reads++; return fixtures; } };
    assert.match(await answer('查工單 DEMO-004', 'unbound', ctx), /尚未獲得授權/);
    assert.match(await answer('我的案件', 'DEMO-USER', ctx), /無權/);
    assert.match(await answer('全體雙週報', user.id, ctx), /無權/);
    assert.equal(reads, 0);
    assert.match(await answer('查工單 DEMO-004', user.id, ctx), /查無/);
    assert.match(await answer('查工單 DEMO-004', user.id, { ...ctx, allowCrossCase: true }), /DEMO-004/);
    const announcement = { date: '2026-11-12', body: '1105｜最新進度' };
    store.saveDraft(announcement);
    assert.match(await answer('最近出貨', user.id, ctx), /尚未發布/);
    store.publish(announcement);
    assert.match(await answer('最近出貨 1105', user.id, ctx), /最新進度/);
    assert.equal(store.draft(), null);
    store.saveManual(user.name, '2026-11-01', '2026-11-14', ['本週完成交接', '', '', '']);
    assert.match(await answer('雙週報 2026-11-01 2026-11-14', user.id, ctx), /本週完成交接/);
    store.removeUser(user.id);
    assert.match(await answer('我的案件', user.id, ctx), /尚未獲得授權/);
  } finally { store.close(); }
});

test('結案率與實際處理包含本期續辦的舊案', () => {
  const rows = fixtures.cases.filter((row) => row.assignee === user.name);
  assert.match(reportText(rows, '2026-11-01', '2026-11-14', user.name), /本期實際處理 3 件｜本期新增 2 件/);
  assert.match(reportText(rows, '2026-11-01', '2026-11-14', user.name), /33.3%/);
});

test('異動建立基準、只排給啟用的負責人，未變更時不重排', () => {
  const store = openStore(':memory:');
  try {
    store.saveUser(user);
    assert.equal(store.stageAlerts(fixtures.cases, 1).seeded, true);
    assert.equal(store.pending().length, 0);
    const changed = fixtures.cases.map((row) => row.id === 'DEMO-001' ? { ...row, status: '已回覆' } : row);
    assert.equal(store.stageAlerts(changed, 2).recipients, 1);
    assert.equal(store.stageAlerts(changed, 3).recipients, 0);
    const items = store.pending();
    assert.equal(items.length, 1);
    assert.equal(items[0].user_id, user.id);
    assert.match(items[0].text, /DEMO-001/);
  } finally { store.close(); }
});

test('HTTP 驗證簽章、禁止群組查詢、登入與推播重試', async () => {
  const store = openStore(':memory:');
  store.saveUser(user);
  let data = fixtures;
  const requests = [];
  let pushAttempts = 0;
  const { server, runAlerts } = makeService({
    store, readSource: async () => data, password: 'integration-test-secret',
    lineSecret: 'test-line-secret', lineToken: 'test-line-token',
    fetcher: async (url, options) => {
      requests.push({ url, headers: options.headers, body: JSON.parse(options.body) });
      const status = url.endsWith('/push') ? (++pushAttempts === 1 ? 503 : 409) : 200;
      return new Response('{}', { status });
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    assert.equal((await fetch(base + '/api/state')).status, 401);
    const login = await fetch(base + '/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"password":"integration-test-secret"}',
    });
    assert.equal(login.status, 200);
    assert.match(login.headers.get('set-cookie'), /HttpOnly/);
    assert.match(login.headers.get('set-cookie'), /Secure/);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    assert.equal((await fetch(base + '/api/state', { headers: { Cookie: cookie } })).status, 200);
    const event = { type: 'message', message: { type: 'text', text: '我的案件' }, replyToken: 'test', source: { type: 'user', userId: user.id } };
    const webhook = async (source, valid) => {
      const body = JSON.stringify({ events: [{ ...event, source }] });
      const signature = valid ? createHmac('sha256', 'test-line-secret').update(body).digest('base64') : 'bad';
      return fetch(base + '/webhook/line', { method: 'POST', headers: { 'x-line-signature': signature }, body });
    };
    assert.equal((await webhook(event.source, false)).status, 401);
    assert.equal(requests.length, 0);
    assert.equal((await webhook(event.source, true)).status, 200);
    assert.match(requests.at(-1).body.messages[0].text, /DEMO-001/);
    assert.equal((await webhook({ type: 'group', userId: user.id }, true)).status, 200);
    assert.match(requests.at(-1).body.messages[0].text, /一對一/);
    assert.equal((await runAlerts()).seeded, true);
    data = { ...fixtures, cases: fixtures.cases.map((row) => row.id === 'DEMO-001' ? { ...row, status: '已回覆' } : row) };
    assert.equal((await runAlerts()).pending, 1);
    assert.equal((await runAlerts()).sent, 1);
    assert.equal(requests.at(-1).headers['X-Line-Retry-Key'], requests.at(-2).headers['X-Line-Retry-Key']);
    assert.equal((await runAlerts()).sent, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  }
});

test('長訊息最多五段，emoji 維持完整', () => {
  const messages = lineMessages('📦'.repeat(16000));
  assert.equal(messages.length, 5);
  assert.ok(messages.every((message) => message.text.length <= 4700));
  assert.ok(messages.slice(0, -1).every((message) => message.text.endsWith('📦')));
});
